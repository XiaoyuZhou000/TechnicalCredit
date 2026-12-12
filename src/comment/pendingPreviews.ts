import { randomUUID } from 'crypto';

/** One previewed comment awaiting Accept or Dismiss, owned by one file. Lines are 0-based. */
export interface PendingItem {
  readonly id: string;
  readonly uri: string;
  readonly start: number;
  readonly end: number;
  /** The text inserted for it, line by line, checked before its lines are deleted. */
  readonly lines?: readonly string[];
}

export interface LineRange {
  readonly start: number;
  readonly end: number;
}

/** A range to track, with the text expected on its lines. */
export interface PreviewRange extends LineRange {
  readonly lines?: readonly string[];
}

/**
 * One edit to a document, as `onDidChangeTextDocument` reports it: the replaced range (0-based,
 * end exclusive) and the new text. Several in one event are applied in the order given.
 */
export interface TextChange {
  readonly startLine: number;
  readonly startCharacter: number;
  readonly endLine: number;
  readonly endCharacter: number;
  readonly text: string;
}

/** What tracking found: whether any item moved or was lost, and the ones lost. */
export interface Reconciliation {
  readonly changed: boolean;
  readonly invalidated: readonly PendingItem[];
}

export type PendingOutcome =
  | 'accepted'
  | 'dismissed'
  | 'replaced'
  | 'invalidated';

export interface PendingResolution {
  readonly id: string;
  readonly uri: string;
  /**
   * `replaced`: a new preview in the same file took its place. `invalidated`: an edit touched
   * its text (an Undo, say), or its document closed. In neither case did the engineer decide.
   */
  readonly outcome: PendingOutcome;
}

/** A file's number of pending previews changed; 0 means none are left. */
export interface PendingChange {
  readonly uri: string;
  readonly count: number;
}

/**
 * Card 17: the labeling UI's pending previews, without the editor. Every operation is scoped to
 * one file, and nothing here ever touches another file's previews. `PendingAnnotation` does the
 * editing and reports every edit; this model decides which lines are whose. See
 * ARCHITECTURE.md, "Background suggestions (card 17)".
 *
 * PR #22 review: an item's range follows the document's own edits (`applyChanges`). It moves for
 * edits above it and is invalidated by any edit that touches it; it is never re-attached by
 * searching for its text, which could find an identical block the engineer kept.
 */
export class PendingPreviews {
  private items: PendingItem[] = [];
  /** Files being re-previewed, by nesting depth: their pending count is held until the end. */
  private readonly replacing = new Map<string, number>();
  private readonly resolvedListeners = new Set<
    (r: PendingResolution) => void
  >();
  private readonly pendingListeners = new Set<(c: PendingChange) => void>();

  constructor(private readonly newId: () => string = randomUUID) {}

  add(uri: string, ranges: readonly PreviewRange[]): readonly string[] {
    const added = ranges.map((range) => ({
      id: this.newId(),
      uri,
      start: range.start,
      end: range.end,
      ...(range.lines !== undefined && { lines: range.lines }),
    }));
    this.items.push(...added);
    this.pendingChanged(uri);
    return added.map((item) => item.id);
  }

  accept(id: string): PendingItem | undefined {
    const item = this.items.find((i) => i.id === id);
    if (item === undefined) {
      return undefined;
    }
    this.items = this.items.filter((i) => i !== item);
    this.resolved({ id, uri: item.uri, outcome: 'accepted' });
    this.pendingChanged(item.uri);
    return item;
  }

  /**
   * Removes the item; the caller deletes `deleteLines`. Later items in the file move up when that
   * deletion is reported through `applyChanges`, so if it never happens nothing moves.
   */
  dismiss(
    id: string,
  ): { item: PendingItem; deleteLines: LineRange } | undefined {
    const item = this.items.find((i) => i.id === id);
    if (item === undefined) {
      return undefined;
    }
    this.items = this.items.filter((i) => i !== item);
    this.resolved({ id, uri: item.uri, outcome: 'dismissed' });
    this.pendingChanged(item.uri);
    return { item, deleteLines: { start: item.start, end: item.end } };
  }

  /** Removes every item of one file; the caller deletes their lines. */
  dismissFile(
    uri: string,
    outcome: 'dismissed' | 'replaced' | 'invalidated' = 'dismissed',
  ): readonly PendingItem[] {
    const removed = this.items.filter((i) => i.uri === uri);
    if (removed.length === 0) {
      return removed;
    }
    this.items = this.items.filter((i) => i.uri !== uri);
    for (const item of removed) {
      this.resolved({ id: item.id, uri, outcome });
    }
    this.pendingChanged(uri);
    return removed;
  }

  /**
   * PR #22 review: moves the file's items for edits wholly above them, and invalidates any item
   * an edit touches. An insert ending exactly at an item's first column moves it only if the
   * inserted text ends with a line break; otherwise it changed the item's first line.
   */
  applyChanges(uri: string, changes: readonly TextChange[]): Reconciliation {
    const mine = this.itemsFor(uri);
    if (mine.length === 0 || changes.length === 0) {
      return { changed: false, invalidated: [] };
    }
    const tracked = new Map(mine.map((item) => [item.id, item]));
    const lost = new Set<string>();
    for (const change of changes) {
      for (const [id, item] of tracked) {
        if (lost.has(id)) {
          continue;
        }
        const shift = shiftFor(item, change);
        if (shift === 'touched') {
          lost.add(id);
        } else if (shift !== 0) {
          tracked.set(id, {
            ...item,
            start: item.start + shift,
            end: item.end + shift,
          });
        }
      }
    }
    const moved = mine.some(
      (item) =>
        !lost.has(item.id) && tracked.get(item.id)?.start !== item.start,
    );
    if (!moved && lost.size === 0) {
      return { changed: false, invalidated: [] };
    }
    return this.settle(uri, tracked, lost);
  }

  /**
   * The final guard: invalidates the file's items whose recorded text isn't exactly at their
   * tracked lines. Nothing is searched for or moved.
   */
  verify(uri: string, lines: readonly string[]): Reconciliation {
    const mine = this.itemsFor(uri);
    const lost = new Set(
      mine.filter((item) => !previewIntact(lines, item)).map((item) => item.id),
    );
    if (lost.size === 0) {
      return { changed: false, invalidated: [] };
    }
    return this.settle(uri, new Map(mine.map((item) => [item.id, item])), lost);
  }

  /**
   * PR #22 review: the file is being re-previewed. Until the matching `endReplace`, it reports
   * one pending preview more than it has, so the labeling hold can't lapse while old previews are
   * deleted and new ones inserted; its other pending changes are held back.
   */
  beginReplace(uri: string): void {
    const depth = this.replacing.get(uri) ?? 0;
    this.replacing.set(uri, depth + 1);
    if (depth === 0) {
      this.emitPending({ uri, count: this.itemsFor(uri).length + 1 });
    }
  }

  /** Ends a replacement, on success or failure, and reports the file's real pending count. */
  endReplace(uri: string): void {
    const depth = this.replacing.get(uri);
    if (depth === undefined) {
      return;
    }
    if (depth > 1) {
      this.replacing.set(uri, depth - 1);
      return;
    }
    this.replacing.delete(uri);
    this.pendingChanged(uri);
  }

  itemsFor(uri: string): readonly PendingItem[] {
    return this.items.filter((i) => i.uri === uri);
  }

  all(): readonly PendingItem[] {
    return [...this.items];
  }

  onResolved(listener: (r: PendingResolution) => void): () => void {
    this.resolvedListeners.add(listener);
    return () => {
      this.resolvedListeners.delete(listener);
    };
  }

  onPending(listener: (c: PendingChange) => void): () => void {
    this.pendingListeners.add(listener);
    return () => {
      this.pendingListeners.delete(listener);
    };
  }

  private settle(
    uri: string,
    tracked: ReadonlyMap<string, PendingItem>,
    lost: ReadonlySet<string>,
  ): Reconciliation {
    const invalidated = [...tracked.values()].filter((item) =>
      lost.has(item.id),
    );
    this.items = this.items.flatMap((item) => {
      if (item.uri !== uri) {
        return [item];
      }
      const kept = tracked.get(item.id);
      return kept === undefined || lost.has(item.id) ? [] : [kept];
    });
    for (const item of invalidated) {
      this.resolved({ id: item.id, uri, outcome: 'invalidated' });
    }
    if (invalidated.length > 0) {
      this.pendingChanged(uri);
    }
    return { changed: true, invalidated };
  }

  private resolved(resolution: PendingResolution): void {
    for (const listener of [...this.resolvedListeners]) {
      try {
        listener(resolution);
      } catch {
        // A listener's failure is its own; the labeling flow carries on.
      }
    }
  }

  private pendingChanged(uri: string): void {
    if (this.replacing.has(uri)) {
      return;
    }
    this.emitPending({ uri, count: this.itemsFor(uri).length });
  }

  private emitPending(change: PendingChange): void {
    for (const listener of [...this.pendingListeners]) {
      try {
        listener(change);
      } catch {
        // A listener's failure is its own; the labeling flow carries on.
      }
    }
  }
}

/** How an edit moves an item: by a number of lines, or `touched` when it changes the item. */
function shiftFor(item: PendingItem, change: TextChange): number | 'touched' {
  const breaks = change.text.split('\n').length - 1;
  const delta = breaks - (change.endLine - change.startLine);
  if (change.startLine > item.end) {
    return 0;
  }
  if (change.endLine < item.start) {
    return delta;
  }
  if (change.endLine === item.start && change.endCharacter === 0) {
    // What ends up on the item's first line, before its own text.
    const before =
      breaks > 0
        ? change.text.slice(change.text.lastIndexOf('\n') + 1)
        : change.startCharacter === 0
          ? change.text
          : 'kept prefix';
    return before === '' ? delta : 'touched';
  }
  return 'touched';
}

/**
 * Card 17: where an insert planned at `insertLine` lands once `removed` previews' lines are
 * deleted: each removed preview wholly above it moves it up by its line count.
 */
export function lineAfterRemoving(
  removed: readonly PendingItem[],
  insertLine: number,
): number {
  return removed.reduce(
    (line, item) =>
      item.end < insertLine ? line - (item.end - item.start + 1) : line,
    insertLine,
  );
}

/**
 * Card 17 (PR #22 review): whether the item's recorded text is exactly on its lines, the check
 * made right before its lines are deleted. An item recorded without text can't be checked.
 */
export function previewIntact(
  lines: readonly string[],
  item: PendingItem,
): boolean {
  return item.lines === undefined || matchesAt(lines, item.lines, item.start);
}

function matchesAt(
  lines: readonly string[],
  expected: readonly string[],
  at: number,
): boolean {
  return (
    at >= 0 &&
    at + expected.length <= lines.length &&
    expected.every((text, i) => lines[at + i] === text)
  );
}
