import type { BackgroundDetector } from '@/background/detector/backgroundDetector';
import {
  LiveCallError,
  MAX_RETRY_AFTER_MS,
} from '@/background/live/liveErrors';
import type { UsageLedger } from '@/background/live/usageLedger';
import type { Clock } from '@/background/scheduler/clock';
import type { Admission } from '@/background/scheduler/scheduler';
import type { ClaudeClient } from '@/detection/detectTechnicalCredit';

/** Why live calls are not allowed now, in the order they are checked (data-model.md). */
export type LiveGateReason =
  | 'off'
  | 'untrusted'
  | 'credential-missing'
  | 'credential-invalid'
  | 'allowance-exhausted'
  | 'paused'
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

/** For card 09's status page: metadata only, never the key (principle VI). */
export interface LiveStatus {
  readonly enabled: boolean;
  readonly gate: LiveGateState;
  readonly credential: CredentialState;
  /** Requests sent in the last 24 hours on this machine. */
  readonly used: number;
  /** 0 when no ledger is attached (tests only). */
  readonly limit: number;
  /** Held back for analyses running in this window. */
  readonly reserved: number;
}

/** The most top-level types one live analysis may cover (spec FR-009). */
export const MAX_LIVE_TYPES = 3;
/** 8 heuristic requests, then at most one ADR check per candidate finding. */
export const MAX_REQUESTS_PER_TYPE = 16;
/** What a running analysis holds back from the usage limit: its worst case (research R2). */
export const RESERVE_PER_ANALYSIS = MAX_LIVE_TYPES * MAX_REQUESTS_PER_TYPE;
/** The pause after a rate limit that suggested no wait (research R5). */
export const DEFAULT_PAUSE_MS = 30_000;

export interface LiveControllerOptions {
  readonly clock: Clock;
  /** The engineer's per-workspace choice; never read from settings a repository can ship. */
  readonly enabled: () => boolean;
  /** VS Code Workspace Trust. */
  readonly trusted: () => boolean;
  /** Whether a key is configured at all; its value never reaches this module. */
  readonly credentialPresent: () => boolean;
  /** The machine-wide usage ledger. Without one there is no usage limit (tests only). */
  readonly ledger?: UsageLedger;
}

/** Words for the log line `waiting for live (<reason>)` and the status page. */
export const GATE_REASON_TEXT: Readonly<Record<LiveGateReason, string>> = {
  off: 'live analysis off',
  untrusted: 'workspace not trusted',
  'credential-missing': 'API key missing',
  'credential-invalid': 'API key rejected',
  'allowance-exhausted': 'allowance exhausted',
  paused: 'rate limited',
  limit: 'usage limit reached',
};

/**
 * Card 15: the owner of the live-call gate. It decides whether a real-mode analysis may start
 * (`Admission`, asked by the scheduler before a call takes a slot) and whether a real-mode call
 * may be made (`gate()`, asked by the background detector), and counts every request it lets
 * through. State is read when asked, so a view is never stale (principle VIII). Holds at most one
 * timer, for the end of a pause or the reset of the usage limit. Never imports `vscode` or the SDK.
 */
export class LiveController implements Admission {
  private readonly clock: Clock;
  private readonly enabled: () => boolean;
  private readonly trusted: () => boolean;
  private readonly credentialPresent: () => boolean;
  private readonly ledger?: UsageLedger;
  private readonly listeners = new Set<() => void>();
  /** Set by a rejected key; cleared only by `retry()`. */
  private credentialInvalid = false;
  /** Set when the provider says the allowance is used up; cleared only by `retry()`. */
  private allowanceExhausted = false;
  /** Set by a rate limit; the gate stays closed until then. */
  private pausedUntil?: number;
  /** Analyses admitted and not yet ended, each holding `RESERVE_PER_ANALYSIS`. */
  private running = 0;
  private timer?: { readonly handle: unknown; readonly due: number };
  private disposed = false;

  constructor(options: LiveControllerOptions) {
    this.clock = options.clock;
    this.enabled = options.enabled;
    this.trusted = options.trusted;
    this.credentialPresent = options.credentialPresent;
    this.ledger = options.ledger;
  }

  gate(): LiveGateState {
    const reason = this.reason();
    if (reason === undefined) {
      return Object.freeze({ open: true });
    }
    const resetsAt = reason === 'limit' ? this.resetsAt() : undefined;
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
    // Asked by the scheduler as it queues the work: make sure a wake-up exists for when the
    // limit resets, even if another window's requests are what filled it.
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
    return Object.freeze({
      enabled: this.enabled(),
      gate: this.gate(),
      credential: this.credential(),
      used: this.ledger?.used() ?? 0,
      limit: this.ledger?.limit ?? 0,
      reserved: this.running * RESERVE_PER_ANALYSIS,
    });
  }

  /**
   * One real-mode analysis starts: it holds back its worst case from the usage limit until the
   * returned `end` is called, which is safe to call more than once.
   */
  begin(): () => void {
    this.running++;
    let ended = false;
    return () => {
      if (ended) {
        return;
      }
      ended = true;
      this.running--;
      this.changed();
    };
  }

  /**
   * Called after anything that may open or close the gate. Listeners are isolated: one that
   * throws can't stop the others (principle VIII). Returns the unsubscribe.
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
   * The engineer asks to try again: clears a rejected key (after the composition root reloaded
   * it) and an exhausted allowance, so the next eligible work may call once more. A rate-limit
   * pause still runs to its end.
   */
  retry(): void {
    this.credentialInvalid = false;
    this.allowanceExhausted = false;
    this.changed();
  }

  /**
   * Wraps the Claude client the real detector uses. Each request first checks that nothing has
   * closed the gate since the analysis started (a rejected key, say) and that the usage limit
   * isn't reached, then is counted before it is sent. A `LiveCallError` thrown by the client
   * closes the gate as its kind says, then fails the request as before. It never retries.
   */
  wrap(client: ClaudeClient): ClaudeClient {
    return async (systemPrompt, userMessage, signal) => {
      const refused = this.sendRefusal();
      if (refused !== undefined) {
        throw new LiveCallError(
          'other',
          `live calls closed: ${GATE_REASON_TEXT[refused]}`,
        );
      }
      if (this.ledger !== undefined) {
        if (this.ledger.used() >= this.ledger.limit) {
          throw new LiveCallError('limit', GATE_REASON_TEXT.limit);
        }
        this.ledger.record();
        this.changed();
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

  private reason(): LiveGateReason | undefined {
    return this.sendRefusal() ?? (this.limitReached() ? 'limit' : undefined);
  }

  /**
   * Whether a request of an analysis already admitted may still be sent. Unlike admission, it
   * ignores the reservation for new analyses: a running analysis already holds its own.
   */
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

  /** A new analysis must fit with every running one at its worst case (research R2). */
  private overBy(): number {
    if (this.ledger === undefined) {
      return 0;
    }
    return (
      this.ledger.used() +
      RESERVE_PER_ANALYSIS * (this.running + 1) -
      this.ledger.limit
    );
  }

  private limitReached(): boolean {
    return this.overBy() > 0;
  }

  /** When enough counted requests age out; `undefined` if only running reservations block. */
  private resetsAt(): number | undefined {
    const over = this.overBy();
    return over > 0 ? this.ledger?.freeAt(over) : undefined;
  }

  /** Closes the gate as the error says; never retries the request (research R5). */
  private react(error: LiveCallError): void {
    switch (error.kind) {
      case 'auth':
        if (!this.credentialInvalid) {
          this.credentialInvalid = true;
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
        this.changed();
        return;
      }
      case 'allowance':
        if (!this.allowanceExhausted) {
          this.allowanceExhausted = true;
          this.changed();
        }
        return;
      case 'limit':
      case 'other':
        return;
    }
  }

  /**
   * Keeps the one timer on the next time the gate can reopen by itself (a pause ending, then
   * the usage limit resetting), or clears it.
   */
  private schedule(): void {
    if (this.disposed) {
      return;
    }
    const reason = this.reason();
    let due: number | undefined;
    if (reason === 'paused') {
      due = this.pausedUntil;
    } else if (reason === 'limit') {
      due = this.resetsAt();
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
        this.changed();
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
