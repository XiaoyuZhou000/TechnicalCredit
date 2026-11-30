import { randomUUID } from 'crypto';

/** One previewed comment awaiting Accept or Dismiss, owned by one file. Lines are 0-based. */
export interface PendingItem {
  readonly id: string;
  readonly uri: string;
  readonly start: number;
  readonly end: number;
  /** The text inserted for it, line by line, so it can be found again and checked before deleting. */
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

/** What `reconcile` found: whether any item moved or was lost, and the ones lost. */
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
   * `replaced`: a new preview in the same file took its place. `invalidated`: its text was
   * undone or edited away, or its document closed. In neither case did the engineer decide.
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
 * one file: dismissing shifts only later items in the same file, and nothing here ever touches
 * another file's previews. `PendingAnnotation` does the editing; this model decides which lines.
 * See ARCHITECTURE.md, "Background suggestions (card 17)".
 */
export class PendingPreviews {
  private items: PendingItem[] = [];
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

  /** Removes the item; the caller deletes `deleteLines`. Later items in the file move up. */
  dismiss(
    id: string,
  ): { item: PendingItem; deleteLines: LineRange } | undefined {
    const item = this.items.find((i) => i.id === id);
    if (item === undefined) {
      return undefined;
    }
    const removed = item.end - item.start + 1;
    this.items = this.items
      .filter((i) => i !== item)
      .map((i) =>
        i.uri === item.uri && i.start > item.end
          ? { ...i, start: i.start - removed, end: i.end - removed }
          : i,
      );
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
   * Card 17 (PR #22 review): finds each of the file's items again in its current lines, at the
   * matching text nearest its recorded start, so edits elsewhere move it and nothing else. An
   * item whose text is gone (undone, or edited) is removed as `invalidated`, so a later Dismiss
   * can never delete the engineer's own lines. Items recorded without text are kept as they are.
   */
  reconcile(uri: string, lines: readonly string[]): Reconciliation {
    const mine = this.itemsFor(uri);
    if (mine.length === 0) {
      return { changed: false, invalidated: [] };
    }
    const claimed: LineRange[] = [];
    const found = new Map<string, PendingItem>();
    const invalidated: PendingItem[] = [];
    for (const item of [...mine].sort((a, b) => a.start - b.start)) {
      if (item.lines === undefined) {
        found.set(item.id, item);
        continue;
      }
      const at = nearestMatch(lines, item.lines, item.start, claimed);
      if (at === undefined) {
        invalidated.push(item);
        continue;
      }
      const moved = { ...item, start: at, end: at + item.lines.length - 1 };
      claimed.push(moved);
      found.set(item.id, moved);
    }
    const changed =
      invalidated.length > 0 ||
      mine.some((item) => found.get(item.id)?.start !== item.start);
    if (!changed) {
      return { changed, invalidated };
    }
    this.items = this.items.flatMap((item) => {
      if (item.uri !== uri) {
        return [item];
      }
      const kept = found.get(item.id);
      return kept === undefined ? [] : [kept];
    });
    for (const item of invalidated) {
      this.resolved({ id: item.id, uri, outcome: 'invalidated' });
    }
    if (invalidated.length > 0) {
      this.pendingChanged(uri);
    }
    return { changed, invalidated };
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
    const change = { uri, count: this.itemsFor(uri).length };
    for (const listener of [...this.pendingListeners]) {
      try {
        listener(change);
      } catch {
        // A listener's failure is its own; the labeling flow carries on.
      }
    }
  }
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

function nearestMatch(
  lines: readonly string[],
  expected: readonly string[],
  from: number,
  claimed: readonly LineRange[],
): number | undefined {
  let best: number | undefined;
  for (let at = 0; at + expected.length <= lines.length; at++) {
    const end = at + expected.length - 1;
    if (
      matchesAt(lines, expected, at) &&
      !claimed.some((range) => at <= range.end && end >= range.start) &&
      (best === undefined || Math.abs(at - from) < Math.abs(best - from))
    ) {
      best = at;
    }
  }
  return best;
}
