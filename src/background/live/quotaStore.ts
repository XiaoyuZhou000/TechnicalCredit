/**
 * Card 15: the machine-wide record of paid live analysis, shared by every VS Code window. See
 * ARCHITECTURE.md, "Live usage controls (card 15)". Timestamps and counts only, never request
 * content or the key.
 */

/** An analysis admitted in some window and not yet ended. */
export interface QuotaReservation {
  readonly id: string;
  readonly window: string;
  /** When it was admitted (epoch ms). */
  readonly at: number;
  /** Whether it has sent its first request, so its attempt is already in `attempts`. */
  readonly consumed: boolean;
  /** Requests it has sent so far; already in `requests`. */
  readonly sent: number;
}

export interface QuotaState {
  /** When each paid analysis attempt sent its first request (epoch ms). */
  readonly attempts: readonly number[];
  /** When each request was sent (epoch ms). */
  readonly requests: readonly number[];
  readonly reservations: readonly QuotaReservation[];
}

export const EMPTY_QUOTA: QuotaState = Object.freeze({
  attempts: [],
  requests: [],
  reservations: [],
});

export type QuotaRead =
  | { readonly ok: true; readonly state: QuotaState }
  | { readonly ok: false; readonly reason: string };

/**
 * Where the shared record lives. `read` sees a consistent state without locking; `transact`
 * applies `update` atomically across windows and returns the state it wrote. `update` returning
 * `undefined` writes nothing. Neither throws: a failure is `{ ok: false }`, and callers fail
 * closed.
 */
export interface QuotaStore {
  read(): QuotaRead;
  transact(
    update: (state: QuotaState) => QuotaState | undefined,
  ): Promise<QuotaRead>;
}

const isTime = (t: unknown): t is number =>
  typeof t === 'number' && Number.isFinite(t);

function isReservation(value: unknown): value is QuotaReservation {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    typeof r.window === 'string' &&
    isTime(r.at) &&
    typeof r.consumed === 'boolean' &&
    typeof r.sent === 'number' &&
    Number.isInteger(r.sent) &&
    r.sent >= 0
  );
}

/** The stored form; anything else is unreadable, never treated as empty. */
export function parseQuotaState(value: unknown): QuotaState | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const v = value as Record<string, unknown>;
  if (
    v.format !== 1 ||
    !Array.isArray(v.attempts) ||
    !v.attempts.every(isTime) ||
    !Array.isArray(v.requests) ||
    !v.requests.every(isTime) ||
    !Array.isArray(v.reservations) ||
    !v.reservations.every(isReservation)
  ) {
    return undefined;
  }
  return {
    attempts: v.attempts as number[],
    requests: v.requests as number[],
    reservations: v.reservations as QuotaReservation[],
  };
}

export function serializeQuotaState(state: QuotaState): unknown {
  return { format: 1, ...state };
}

/**
 * For tests and the live smoke check: one process, so a promise chain is the lock. `failReads`
 * and `failWrites` let tests fail closed on demand.
 */
export class MemoryQuotaStore implements QuotaStore {
  failReads = false;
  failWrites = false;
  private value: unknown = undefined;
  private chain: Promise<unknown> = Promise.resolve();

  read(): QuotaRead {
    if (this.failReads) {
      return { ok: false, reason: 'usage record unreadable' };
    }
    if (this.value === undefined) {
      return { ok: true, state: EMPTY_QUOTA };
    }
    const state = parseQuotaState(this.value);
    return state === undefined
      ? { ok: false, reason: 'usage record unreadable' }
      : { ok: true, state };
  }

  transact(
    update: (state: QuotaState) => QuotaState | undefined,
  ): Promise<QuotaRead> {
    const run = this.chain.then((): QuotaRead => {
      const read = this.read();
      if (!read.ok) {
        return read;
      }
      const next = update(read.state);
      if (next === undefined) {
        return read;
      }
      if (this.failWrites) {
        return { ok: false, reason: 'usage record not saved' };
      }
      this.value = JSON.parse(JSON.stringify(serializeQuotaState(next)));
      return { ok: true, state: next };
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Holds every transaction from now on until the returned function is called, as a lock held
   * by another window would. Lets tests act while an update is waiting.
   */
  hold(): () => void {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.chain = this.chain.then(() => gate);
    return release;
  }

  /** Plants a raw stored value, as a corrupt or foreign file would hold. */
  rawSet(value: unknown): void {
    this.value = value;
  }
}
