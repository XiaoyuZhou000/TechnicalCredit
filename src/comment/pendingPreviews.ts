import { randomUUID } from 'crypto';

/** One previewed comment awaiting Accept or Dismiss, owned by one file. Lines are 0-based. */
export interface PendingItem {
  readonly id: string;
  readonly uri: string;
  readonly start: number;
  readonly end: number;
}

export interface LineRange {
  readonly start: number;
  readonly end: number;
}

export interface PendingResolution {
  readonly id: string;
  readonly uri: string;
  /** `replaced`: a new preview in the same file took its place; the engineer didn't decide. */
  readonly outcome: 'accepted' | 'dismissed' | 'replaced';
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

  add(uri: string, ranges: readonly LineRange[]): readonly string[] {
    const added = ranges.map((range) => ({
      id: this.newId(),
      uri,
      start: range.start,
      end: range.end,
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
    outcome: 'dismissed' | 'replaced' = 'dismissed',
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
