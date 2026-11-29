import type { CacheStore } from '@/background/cache/resultCache';
import type { Clock } from '@/background/scheduler/clock';

/** Each window's key is this prefix plus its id; nothing else in the store is touched. */
export const LEDGER_KEY_PREFIX = 'technicalCredit.liveUsage.v1:';
/** Live requests allowed per rolling window, across every window on the machine (spec FR-007). */
export const DEFAULT_USAGE_LIMIT = 400;
export const USAGE_WINDOW_MS = 24 * 60 * 60 * 1000;

interface StoredValue {
  readonly format: 1;
  readonly sentAt: readonly number[];
}

export interface UsageLedgerOptions {
  /** `context.globalState`: machine-wide, kept across restarts, never synced. */
  readonly store: CacheStore;
  /** This window's own key; `vscode.env.sessionId` in the composition root. */
  readonly windowId: string;
  /** Epoch milliseconds, so entries mean the same thing after a restart. */
  readonly clock: Pick<Clock, 'now'>;
  readonly limit?: number;
}

/** Only a value this ledger wrote is read; anything else counts as no entries (data-model.md). */
function entriesOf(value: unknown): number[] {
  if (
    typeof value !== 'object' ||
    value === null ||
    (value as Partial<StoredValue>).format !== 1
  ) {
    return [];
  }
  const sentAt = (value as Partial<StoredValue>).sentAt;
  if (!Array.isArray(sentAt)) {
    return [];
  }
  return sentAt.filter(
    (t): t is number => typeof t === 'number' && Number.isFinite(t),
  );
}

/**
 * Card 15 (research R3): live Claude requests sent in the last 24 hours on this machine. Every
 * window writes only its own key, so two windows writing at once can't drop each other's entries
 * (known issue 27's race); reads sum every window's key. Holds timestamps only, never request
 * content. Never throws: a store that fails is treated as empty, and this window keeps counting
 * in memory.
 */
export class UsageLedger {
  readonly limit: number;
  private readonly store: CacheStore;
  private readonly key: string;
  private readonly clock: Pick<Clock, 'now'>;
  private own: number[];

  constructor(options: UsageLedgerOptions) {
    this.store = options.store;
    this.key = `${LEDGER_KEY_PREFIX}${options.windowId}`;
    this.clock = options.clock;
    this.limit = options.limit ?? DEFAULT_USAGE_LIMIT;
    this.own = this.read(this.key);
    this.removeStaleWindows();
  }

  /** Requests sent in the last 24 hours by every window on this machine. */
  used(): number {
    return this.recent().length;
  }

  /** One request is about to be sent now. */
  record(): void {
    const now = this.clock.now();
    this.own = this.fresh(this.own, now);
    this.own.push(now);
    this.write(this.key, { format: 1, sentAt: this.own });
  }

  /**
   * When `count` more of the counted requests will have aged out: now for 0, `undefined` if
   * fewer than `count` are counted.
   */
  freeAt(count: number): number | undefined {
    if (count <= 0) {
      return this.clock.now();
    }
    const sorted = this.recent().sort((a, b) => a - b);
    const entry = sorted[count - 1];
    return entry === undefined ? undefined : entry + USAGE_WINDOW_MS;
  }

  private recent(): number[] {
    const now = this.clock.now();
    this.own = this.fresh(this.own, now);
    const others = this.otherKeys().flatMap((key) =>
      this.fresh(this.read(key), now),
    );
    return [...this.own, ...others];
  }

  private fresh(entries: readonly number[], now: number): number[] {
    return entries.filter((t) => now - t < USAGE_WINDOW_MS);
  }

  private otherKeys(): string[] {
    try {
      return (this.store.keys?.() ?? []).filter(
        (key) => key.startsWith(LEDGER_KEY_PREFIX) && key !== this.key,
      );
    } catch {
      return [];
    }
  }

  /** Windows that sent nothing in the last 24 hours, or left an unreadable value, are removed. */
  private removeStaleWindows(): void {
    const now = this.clock.now();
    for (const key of this.otherKeys()) {
      if (this.fresh(this.read(key), now).length === 0) {
        this.write(key, undefined);
      }
    }
  }

  private read(key: string): number[] {
    try {
      return entriesOf(this.store.get(key));
    } catch {
      return [];
    }
  }

  private write(key: string, value: StoredValue | undefined): void {
    try {
      void Promise.resolve(this.store.update(key, value)).catch(
        () => undefined,
      );
    } catch {
      // A store that throws is like one that rejects: this window still counts in memory.
    }
  }
}
