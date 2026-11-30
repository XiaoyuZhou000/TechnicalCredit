import { AsyncLocalStorage } from 'async_hooks';

import type {
  BackgroundDetector,
  LiveSessionHandle,
} from '@/background/detector/backgroundDetector';
import {
  LiveCallError,
  MAX_RETRY_AFTER_MS,
} from '@/background/live/liveErrors';
import type {
  QuotaLedger,
  QuotaReservationHandle,
} from '@/background/live/quotaLedger';
import type { Clock } from '@/background/scheduler/clock';
import type { Admission } from '@/background/scheduler/scheduler';
import type { ClaudeClient } from '@/detection/detectTechnicalCredit';

/**
 * Why live calls are not allowed now, in the order they are checked. See ARCHITECTURE.md,
 * "Live usage controls (card 15)".
 */
export type LiveGateReason =
  | 'off'
  | 'untrusted'
  | 'credential-missing'
  | 'credential-invalid'
  | 'allowance-exhausted'
  | 'paused'
  | 'quota-unavailable'
  | 'limit';

export interface LiveGateState {
  readonly open: boolean;
  /** Set exactly when `open` is false: the first reason that applies. */
  readonly reason?: LiveGateReason;
  /** With `paused`: when the rate-limit pause ends. */
  readonly pausedUntil?: number;
  /** With `limit`: the earliest time a new analysis can be admitted, if known. */
  readonly resetsAt?: number;
}

export type CredentialState = 'present' | 'missing' | 'invalid';

export interface LiveUsage {
  readonly used: number;
  /** Held for admitted analyses that haven't used it yet. */
  readonly reserved: number;
  readonly limit: number;
}

/** For card 09's status page: metadata only, never the key (constitution VI). */
export interface LiveStatus {
  readonly enabled: boolean;
  readonly gate: LiveGateState;
  readonly credential: CredentialState;
  /** Paid analysis attempts in the last 24 h on this machine; absent without a ledger (tests). */
  readonly attempts?: LiveUsage;
  readonly requests?: LiveUsage;
}

/** The most top-level types one live analysis may cover. */
export const MAX_LIVE_TYPES = 3;
/** 8 heuristic requests, then at most one ADR check per candidate finding. */
export const MAX_REQUESTS_PER_TYPE = 16;
/** Requests an admitted analysis holds back from the request ceiling: its worst case. */
export const RESERVE_PER_ANALYSIS = MAX_LIVE_TYPES * MAX_REQUESTS_PER_TYPE;
/** The pause after a rate limit that suggested no wait. */
export const DEFAULT_PAUSE_MS = 30_000;
/** How often an unreliable usage record, or a limit held only by reservations, is checked again. */
export const QUOTA_RECHECK_MS = 30_000;

export interface LiveControllerOptions {
  readonly clock: Clock;
  /** The engineer's per-workspace choice; never read from settings a repository can ship. */
  readonly enabled: () => boolean;
  /** VS Code Workspace Trust. */
  readonly trusted: () => boolean;
  /** Whether a key is configured at all; its value never reaches this module. */
  readonly credentialPresent: () => boolean;
  /** The machine-wide quota. Without one there is no usage limit (tests only). */
  readonly ledger?: QuotaLedger;
}

/** Words for the log line `waiting for live (<reason>)` and the status page. */
export const GATE_REASON_TEXT: Readonly<Record<LiveGateReason, string>> = {
  off: 'live analysis off',
  untrusted: 'workspace not trusted',
  'credential-missing': 'API key missing',
  'credential-invalid': 'API key rejected',
  'allowance-exhausted': 'allowance exhausted',
  paused: 'rate limited',
  'quota-unavailable': 'usage record unavailable',
  limit: 'usage limit reached',
};

/** One admitted real-mode analysis: its quota reservation, and the gate closures it saw. */
class LiveSession implements LiveSessionHandle {
  constructor(
    private readonly controller: LiveController,
    readonly reservation: QuotaReservationHandle | undefined,
    private readonly closuresAtStart: number,
    private readonly storage: AsyncLocalStorage<LiveSession>,
  ) {}

  run<T>(work: () => Promise<T>): Promise<T> {
    return this.storage.run(this, work);
  }

  /** Set when this analysis must stop for a reason of its own, such as an expired lease. */
  private stopped = false;

  interrupted(): boolean {
    return (
      this.stopped || this.controller.closureCount() !== this.closuresAtStart
    );
  }

  markInterrupted(): void {
    this.stopped = true;
  }

  end(): void {
    void this.reservation?.release().then(() => this.controller.changed());
  }
}

/**
 * Card 15: the owner of the live-call gate. The scheduler asks it before a real-mode call takes
 * a slot (`Admission`), the background detector asks it as the call starts (`gate()`, then
 * `begin()`, which reserves quota atomically across windows), and the real detector's client goes
 * through `wrap()`, which records each request against the analysis's reservation before sending
 * it. State is read when asked (constitution VIII). It fails closed: an unreadable or unsaved
 * usage record closes the gate until a re-check succeeds. At most one timer. Never imports
 * `vscode` or the SDK.
 */
export class LiveController implements Admission {
  private readonly clock: Clock;
  private readonly enabledSetting: () => boolean;
  /** The engineer's latest choice in this window, ahead of the saved setting. */
  private enabledNow?: boolean;
  private readonly trusted: () => boolean;
  private readonly credentialPresent: () => boolean;
  private readonly ledger?: QuotaLedger;
  private readonly listeners = new Set<() => void>();
  private readonly sessions = new AsyncLocalStorage<LiveSession>();
  /** Set by a rejected key; cleared only by `retry()`. */
  private credentialInvalid = false;
  /** Set when the provider says the allowance is used up; cleared only by `retry()`. */
  private allowanceExhausted = false;
  /** Set by a rate limit; the gate stays closed until then. */
  private pausedUntil?: number;
  /** A reservation or request couldn't be recorded; closed until a probe succeeds. */
  private quotaFailed = false;
  /** When a closed-by-quota gate is next checked, while no better time is known. */
  private recheckAt?: number;
  /** Counts every closing of the gate, so a session can tell it was interrupted. */
  private closures = 0;
  private timer?: { readonly handle: unknown; readonly due: number };
  private disposed = false;

  constructor(options: LiveControllerOptions) {
    this.clock = options.clock;
    this.enabledSetting = options.enabled;
    this.trusted = options.trusted;
    this.credentialPresent = options.credentialPresent;
    this.ledger = options.ledger;
  }

  gate(): LiveGateState {
    const reason = this.reason();
    if (reason === undefined) {
      return Object.freeze({ open: true });
    }
    const resetsAt =
      reason === 'limit' ? this.ledger?.view().resetsAt : undefined;
    const pausedUntil = reason === 'paused' ? this.pausedUntil : undefined;
    return Object.freeze({
      open: false,
      reason,
      ...(pausedUntil !== undefined && { pausedUntil }),
      ...(resetsAt !== undefined && { resetsAt }),
    });
  }

  admits(): boolean {
    return this.reason() === undefined;
  }

  refusal(): string | undefined {
    const reason = this.reason();
    if (reason === undefined) {
      return undefined;
    }
    // Asked as the scheduler queues work: make sure something wakes it when this can change.
    this.schedule();
    return GATE_REASON_TEXT[reason];
  }

  credential(): CredentialState {
    if (!this.credentialPresent()) {
      return 'missing';
    }
    return this.credentialInvalid ? 'invalid' : 'present';
  }

  status(): LiveStatus {
    const view = this.ledger?.view();
    return Object.freeze({
      enabled: this.enabled(),
      gate: this.gate(),
      credential: this.credential(),
      ...(view !== undefined && {
        attempts: usage(
          view.attemptsUsed,
          view.attemptsReserved,
          view.attemptLimit,
        ),
        requests: usage(
          view.requestsUsed,
          view.requestsReserved,
          view.requestLimit,
        ),
      }),
    });
  }

  /**
   * A real-mode analysis is starting: reserves one attempt and its worst-case requests in the
   * shared record, atomically. `undefined` means it may not start now; the scheduler keeps the
   * work and tries again when the gate changes.
   */
  async begin(): Promise<LiveSessionHandle | undefined> {
    // Captured before admission waits on the shared record: a closing of the gate meanwhile
    // (Disable, a rejected key, a rate limit) must count against this analysis.
    const closuresAtStart = this.closures;
    if (this.sendRefusal() !== undefined) {
      return undefined;
    }
    if (this.ledger === undefined) {
      return new LiveSession(this, undefined, closuresAtStart, this.sessions);
    }
    const outcome = await this.ledger.admit();
    if (!outcome.ok) {
      if (outcome.reason === 'unavailable') {
        this.quotaFailure();
      } else {
        this.changed();
      }
      return undefined;
    }
    // The gate closed while admission waited: give the reservation back unused and don't
    // start. The scheduler keeps the content for when the gate reopens.
    if (this.closures !== closuresAtStart || this.sendRefusal() !== undefined) {
      await outcome.handle.release();
      this.changed();
      return undefined;
    }
    return new LiveSession(
      this,
      outcome.handle,
      closuresAtStart,
      this.sessions,
    );
  }

  /** How many times the gate has closed; sessions compare it to spot an interruption. */
  closureCount(): number {
    return this.closures;
  }

  /**
   * Called after anything that may open or close the gate. Listeners are isolated: one that
   * throws can't stop the others (constitution VIII). Returns the unsubscribe.
   */
  onChange(listener: () => void): () => void {
    if (this.disposed) {
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** For the composition root: the enablement, trust or key may have changed. */
  changed(): void {
    this.schedule();
    this.notify();
  }

  /**
   * The engineer switched live analysis off. Closes the gate in memory at once, before the
   * choice is saved, so nothing new starts or sends in between; running analyses count as
   * interrupted.
   */
  disable(): void {
    this.enabledNow = false;
    this.closures++;
    this.changed();
  }

  /** The engineer switched live analysis on; takes effect at once, before it is saved. */
  enable(): void {
    this.enabledNow = true;
    this.changed();
  }

  /**
   * The engineer asks to try again: clears a rejected key (after the composition root reloaded
   * it) and an exhausted allowance, and re-checks an unavailable usage record. A rate-limit pause
   * still runs to its end.
   */
  retry(): void {
    this.credentialInvalid = false;
    this.allowanceExhausted = false;
    if (this.quotaFailed) {
      void this.recheckQuota();
    }
    this.ledger?.invalidate();
    this.changed();
  }

  /**
   * Wraps the real detector's Claude client. Each request must belong to an admitted session,
   * must find the gate still open (a rejected key, say, stops the rest of the analysis), and is
   * recorded against the session's reservation before it is sent; if it can't be recorded, it is
   * not sent. A `LiveCallError` from the client closes the gate as its kind says, then fails the
   * request as before. It never retries.
   */
  wrap(client: ClaudeClient): ClaudeClient {
    return async (systemPrompt, userMessage, signal) => {
      const session = this.sessions.getStore();
      if (session === undefined) {
        throw new LiveCallError(
          'other',
          'live calls closed: no admitted analysis',
        );
      }
      const refused = this.sendRefusal();
      if (refused !== undefined) {
        throw new LiveCallError(
          'other',
          `live calls closed: ${GATE_REASON_TEXT[refused]}`,
        );
      }
      if (session.reservation !== undefined) {
        const recorded = await session.reservation.record();
        if (recorded === 'unavailable') {
          this.quotaFailure();
          throw new LiveCallError(
            'other',
            `live calls closed: ${GATE_REASON_TEXT['quota-unavailable']}`,
          );
        }
        if (recorded === 'expired') {
          // Its lease lapsed (or its requests ran out): another window may hold that budget now.
          session.markInterrupted();
          throw new LiveCallError('limit', 'live analysis reservation expired');
        }
        this.changed();
        // Recording can wait on the lock while the gate closes or the analysis is cancelled, so
        // check again right before sending. The request stays counted: that only overcounts.
        const late = this.sendRefusal();
        if (late !== undefined) {
          throw new LiveCallError(
            'other',
            `live calls closed: ${GATE_REASON_TEXT[late]}`,
          );
        }
        if (signal.aborted) {
          throw signal.reason;
        }
      }
      try {
        return await client(systemPrompt, userMessage, signal);
      } catch (error) {
        if (error instanceof LiveCallError) {
          this.react(error);
        }
        throw error;
      }
    };
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.clearTimer();
  }

  private enabled(): boolean {
    return this.enabledNow ?? this.enabledSetting();
  }

  private reason(): LiveGateReason | undefined {
    const refused = this.sendRefusal();
    if (refused !== undefined || this.ledger === undefined) {
      return refused;
    }
    if (this.quotaFailed) {
      return 'quota-unavailable';
    }
    const view = this.ledger.view();
    if (!view.reliable) {
      return 'quota-unavailable';
    }
    return view.admits ? undefined : 'limit';
  }

  /** Whether a request of an already admitted analysis may still be sent. */
  private sendRefusal(): LiveGateReason | undefined {
    if (!this.enabled()) {
      return 'off';
    }
    if (!this.trusted()) {
      return 'untrusted';
    }
    if (!this.credentialPresent()) {
      return 'credential-missing';
    }
    if (this.credentialInvalid) {
      return 'credential-invalid';
    }
    if (this.allowanceExhausted) {
      return 'allowance-exhausted';
    }
    if (this.pausedUntil !== undefined && this.pausedUntil > this.clock.now()) {
      return 'paused';
    }
    return undefined;
  }

  private quotaFailure(): void {
    if (!this.quotaFailed) {
      this.quotaFailed = true;
      this.closures++;
    }
    this.changed();
  }

  private async recheckQuota(): Promise<void> {
    if (this.ledger !== undefined && (await this.ledger.probe())) {
      this.quotaFailed = false;
    }
    this.changed();
  }

  /** Closes the gate as the error says; never retries the request. */
  private react(error: LiveCallError): void {
    switch (error.kind) {
      case 'auth':
        if (!this.credentialInvalid) {
          this.credentialInvalid = true;
          this.closures++;
          this.changed();
        }
        return;
      case 'rate-limit': {
        const wait = Math.min(
          error.retryAfterMs ?? DEFAULT_PAUSE_MS,
          MAX_RETRY_AFTER_MS,
        );
        const until = this.clock.now() + wait;
        if (this.pausedUntil === undefined || until > this.pausedUntil) {
          this.pausedUntil = until;
        }
        this.closures++;
        this.changed();
        return;
      }
      case 'allowance':
        if (!this.allowanceExhausted) {
          this.allowanceExhausted = true;
          this.closures++;
          this.changed();
        }
        return;
      case 'limit':
      case 'other':
        return;
    }
  }

  /**
   * Keeps the one timer on the next time the gate can reopen by itself: a pause ending, the
   * usage limit resetting, or a re-check of the usage record. Clears it otherwise.
   */
  private schedule(): void {
    if (this.disposed) {
      return;
    }
    const reason = this.reason();
    let due: number | undefined;
    if (reason === 'paused') {
      due = this.pausedUntil;
    } else if (reason === 'limit' || reason === 'quota-unavailable') {
      const resetsAt =
        reason === 'limit' ? this.ledger?.view().resetsAt : undefined;
      if (resetsAt !== undefined) {
        due = resetsAt;
      } else {
        this.recheckAt ??= this.clock.now() + QUOTA_RECHECK_MS;
        due = this.recheckAt;
      }
    }
    if (reason !== 'limit' && reason !== 'quota-unavailable') {
      this.recheckAt = undefined;
    }
    if (due === this.timer?.due) {
      return;
    }
    this.clearTimer();
    if (due === undefined) {
      return;
    }
    const handle = this.clock.setTimeout(
      () => {
        this.timer = undefined;
        this.recheckAt = undefined;
        this.ledger?.invalidate();
        if (this.quotaFailed) {
          void this.recheckQuota();
        } else {
          this.changed();
        }
      },
      Math.max(0, due - this.clock.now()),
    );
    this.timer = { handle, due };
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer.handle);
      this.timer = undefined;
    }
  }

  private notify(): void {
    if (this.disposed) {
      return;
    }
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A listener's failure is its own; the scheduler and status page still hear the change.
      }
    }
  }
}

function usage(used: number, reserved: number, limit: number): LiveUsage {
  return Object.freeze({ used, reserved, limit });
}

/**
 * The scheduler's admission for the background detector: mock-mode calls cost nothing and are
 * always admitted; real-mode calls ask the live controller. A mode switch is announced as a
 * version change, so it also wakes the scheduler to drain work held for the gate.
 */
export function modeAdmission(options: {
  readonly detector: Pick<BackgroundDetector, 'mode' | 'onVersionChange'>;
  readonly controller: Pick<LiveController, 'refusal' | 'onChange'>;
}): Admission {
  const { detector, controller } = options;
  return {
    refusal: () =>
      detector.mode === 'mock' ? undefined : controller.refusal(),
    onChange: (listener) => {
      const fromController = controller.onChange(listener);
      const fromDetector = detector.onVersionChange(() => listener());
      return () => {
        fromController();
        fromDetector();
      };
    },
  };
}
