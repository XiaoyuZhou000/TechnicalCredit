import type {
  QuotaRead,
  QuotaReservation,
  QuotaState,
  QuotaStore,
} from '@/background/live/quotaStore';
import type { Clock } from '@/background/scheduler/clock';

/** Paid analysis attempts allowed per rolling window, across every window on the machine. */
export const DEFAULT_ATTEMPT_LIMIT = 400;
/** A separate hard ceiling on requests: 400 attempts × 8 requests. */
export const DEFAULT_REQUEST_LIMIT = 3_200;
export const USAGE_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * An admitted analysis's lease: left unrenewed this long, it is taken as abandoned (its window
 * died) and its budget freed. Each recorded request renews it; an active analysis records at
 * least once per type, and the real detector's 5-minute file timeout ends it well within this.
 */
export const RESERVATION_TTL_MS = 10 * 60 * 1000;
/** How long a read of the shared record is reused before reading it again. */
const READ_CACHE_MS = 2_000;

export interface QuotaLedgerOptions {
  readonly store: QuotaStore;
  /** This window's id; `vscode.env.sessionId` in the composition root. */
  readonly windowId: string;
  /** Epoch milliseconds, so the record means the same thing in every window and after restarts. */
  readonly clock: Clock;
  readonly attemptLimit?: number;
  readonly requestLimit?: number;
  /** Requests held back for each admitted analysis: its worst case. */
  readonly reservePerAnalysis: number;
}

/** What the record allows now, as this window last read it. */
export interface QuotaView {
  readonly reliable: boolean;
  /** Why the record can't be trusted, when it can't. */
  readonly reason?: string;
  readonly attemptsUsed: number;
  readonly attemptsReserved: number;
  readonly attemptLimit: number;
  readonly requestsUsed: number;
  readonly requestsReserved: number;
  readonly requestLimit: number;
  /** Whether one more analysis fits both limits. */
  readonly admits: boolean;
  /** When counted entries will have aged out enough to admit one, if that alone would do it. */
  readonly resetsAt?: number;
}

/** One admitted analysis's hold on the shared record. */
export interface QuotaReservationHandle {
  /**
   * Records one request about to be sent (and the attempt, on the first), and renews the
   * reservation's lease. `expired`: the reservation is gone (released, or it outlived its lease)
   * or its requests are used up, so nothing is recorded and the request must not be sent.
   * `unavailable`: the record couldn't be read or saved; fail closed.
   */
  record(): Promise<RecordOutcome>;
  /** Gives back what the analysis didn't use. Safe to call more than once. */
  release(): Promise<void>;
}

export type RecordOutcome = 'recorded' | 'expired' | 'unavailable';

export type ReserveOutcome =
  | { readonly ok: true; readonly handle: QuotaReservationHandle }
  | { readonly ok: false; readonly reason: 'limit' | 'unavailable' };

/**
 * Card 15 (ARCHITECTURE.md, "Live usage controls (card 15)"): paid analysis attempts and
 * requests in the last 24 hours on this machine, shared by every window through a
 * `QuotaStore`. Admission is atomic across windows: `reserve` checks both limits and records the
 * reservation in one transaction, holding one attempt and the analysis's worst-case requests, so
 * no analysis can run out of budget part-way. An attempt is counted when its first request is
 * sent, so a skip that sends nothing costs no attempt. Entries dated in the future (the clock was
 * set back) are rebased to now and saved, so the window can't stay blocked for days.
 */
export class QuotaLedger {
  readonly attemptLimit: number;
  readonly requestLimit: number;
  private readonly store: QuotaStore;
  private readonly windowId: string;
  private readonly clock: Clock;
  private readonly reserve: number;
  private cache?: { readonly at: number; readonly read: QuotaRead };
  private nextId = 0;

  constructor(options: QuotaLedgerOptions) {
    this.store = options.store;
    this.windowId = options.windowId;
    this.clock = options.clock;
    this.attemptLimit = options.attemptLimit ?? DEFAULT_ATTEMPT_LIMIT;
    this.requestLimit = options.requestLimit ?? DEFAULT_REQUEST_LIMIT;
    this.reserve = options.reservePerAnalysis;
  }

  view(): QuotaView {
    const read = this.current();
    if (!read.ok) {
      return {
        reliable: false,
        reason: read.reason,
        attemptsUsed: 0,
        attemptsReserved: 0,
        attemptLimit: this.attemptLimit,
        requestsUsed: 0,
        requestsReserved: 0,
        requestLimit: this.requestLimit,
        admits: false,
      };
    }
    return this.evaluate(read.state);
  }

  /** Reads the shared record again on the next view, rather than reusing a recent read. */
  invalidate(): void {
    this.cache = undefined;
  }

  /** Writes nothing new: succeeds only if the record can be read, locked and saved now. */
  async probe(): Promise<boolean> {
    const read = await this.store.transact((state) =>
      this.normalize(state, this.clock.now()),
    );
    this.remember(read);
    return read.ok;
  }

  async admit(): Promise<ReserveOutcome> {
    let refused = false;
    const id = `${this.windowId}:${this.clock.now()}:${++this.nextId}`;
    const read = await this.store.transact((state) => {
      const now = this.clock.now();
      const normal = this.normalize(state, now);
      if (!this.evaluate(normal).admits) {
        refused = true;
        return normal;
      }
      return {
        ...normal,
        reservations: [
          ...normal.reservations,
          { id, window: this.windowId, at: now, consumed: false, sent: 0 },
        ],
      };
    });
    this.remember(read);
    if (!read.ok) {
      return { ok: false, reason: 'unavailable' };
    }
    if (refused) {
      return { ok: false, reason: 'limit' };
    }
    return { ok: true, handle: this.handle(id) };
  }

  private handle(id: string): QuotaReservationHandle {
    let released = false;
    return {
      record: async () => {
        if (released) {
          return 'expired';
        }
        let found = false;
        const read = await this.store.transact((state) => {
          const now = this.clock.now();
          const normal = this.normalize(state, now);
          const mine = normal.reservations.find((r) => r.id === id);
          // Gone (released, or past its lease and possibly taken by another window) or used up:
          // recording it could push either limit over its ceiling, so nothing is written.
          if (mine === undefined || mine.sent >= this.reserve) {
            return undefined;
          }
          found = true;
          return {
            attempts: mine.consumed
              ? normal.attempts
              : [...normal.attempts, now],
            requests: [...normal.requests, now],
            reservations: normal.reservations.map((r) =>
              r.id === id
                ? { ...r, at: now, consumed: true, sent: r.sent + 1 }
                : r,
            ),
          };
        });
        this.remember(read);
        if (!read.ok) {
          return 'unavailable';
        }
        return found ? 'recorded' : 'expired';
      },
      release: async () => {
        if (released) {
          return;
        }
        released = true;
        const read = await this.store.transact((state) => {
          const normal = this.normalize(state, this.clock.now());
          return {
            ...normal,
            reservations: normal.reservations.filter((r) => r.id !== id),
          };
        });
        this.remember(read);
      },
    };
  }

  private current(): QuotaRead {
    const now = this.clock.now();
    if (this.cache !== undefined) {
      // A negative age means the clock moved back: read again, so future-dated entries are
      // rebased instead of an old view being kept until the clock catches up.
      const age = now - this.cache.at;
      if (age >= 0 && age < READ_CACHE_MS) {
        return this.cache.read;
      }
    }
    const read = this.store.read();
    if (read.ok && this.hasFutureEntries(read.state, now)) {
      // Saved, not just shown: a rebased entry must age out from now, not from its old date.
      void this.probe();
    }
    const normal: QuotaRead = read.ok
      ? { ok: true, state: this.normalize(read.state, now) }
      : read;
    this.cache = { at: now, read: normal };
    return normal;
  }

  private remember(read: QuotaRead): void {
    this.cache = { at: this.clock.now(), read };
  }

  private hasFutureEntries(state: QuotaState, now: number): boolean {
    return (
      state.attempts.some((t) => t > now) ||
      state.requests.some((t) => t > now) ||
      state.reservations.some((r) => r.at > now)
    );
  }

  /** Rebases future-dated entries to now, and drops aged-out entries and abandoned reservations. */
  private normalize(state: QuotaState, now: number): QuotaState {
    const recent = (times: readonly number[]): number[] =>
      times
        .map((t) => Math.min(t, now))
        .filter((t) => now - t < USAGE_WINDOW_MS);
    return {
      attempts: recent(state.attempts),
      requests: recent(state.requests),
      reservations: state.reservations
        .map((r): QuotaReservation => (r.at > now ? { ...r, at: now } : r))
        .filter((r) => now - r.at < RESERVATION_TTL_MS),
    };
  }

  private evaluate(state: QuotaState): QuotaView {
    const attemptsUsed = state.attempts.length;
    const attemptsReserved = state.reservations.filter(
      (r) => !r.consumed,
    ).length;
    const requestsUsed = state.requests.length;
    const requestsReserved = state.reservations.reduce(
      (sum, r) => sum + Math.max(0, this.reserve - r.sent),
      0,
    );
    const attemptsOver =
      attemptsUsed + attemptsReserved + 1 - this.attemptLimit;
    const requestsOver =
      requestsUsed + requestsReserved + this.reserve - this.requestLimit;
    const admits = attemptsOver <= 0 && requestsOver <= 0;
    let resetsAt: number | undefined;
    if (!admits) {
      const freeAt = (times: readonly number[], over: number) =>
        over <= 0 ? -Infinity : agedOutAt(times, over);
      const at = Math.max(
        freeAt(state.attempts, attemptsOver),
        freeAt(state.requests, requestsOver),
      );
      resetsAt = Number.isFinite(at) ? at : undefined;
    }
    return {
      reliable: true,
      attemptsUsed,
      attemptsReserved,
      attemptLimit: this.attemptLimit,
      requestsUsed,
      requestsReserved,
      requestLimit: this.requestLimit,
      admits,
      ...(resetsAt !== undefined && { resetsAt }),
    };
  }
}

/** When `count` of `times` will have aged out; `Infinity` if fewer are counted. */
function agedOutAt(times: readonly number[], count: number): number {
  const sorted = [...times].sort((a, b) => a - b);
  const entry = sorted[count - 1];
  return entry === undefined ? Infinity : entry + USAGE_WINDOW_MS;
}
