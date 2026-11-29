import type { BackgroundDetector } from '@/background/detector/backgroundDetector';
import type { Clock } from '@/background/scheduler/clock';
import { LiveCallError } from '@/background/live/liveErrors';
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
  readonly used: number;
  readonly limit: number;
  readonly reserved: number;
}

export interface LiveControllerOptions {
  readonly clock: Clock;
  /** The engineer's per-workspace choice; never read from settings a repository can ship. */
  readonly enabled: () => boolean;
  /** VS Code Workspace Trust. */
  readonly trusted: () => boolean;
  /** Whether a key is configured at all; its value never reaches this module. */
  readonly credentialPresent: () => boolean;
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
 * may be made (`gate()`, asked by the background detector). State is read when asked, so a view
 * is never stale (principle VIII). Never imports `vscode` or the SDK.
 */
export class LiveController implements Admission {
  private readonly clock: Clock;
  private readonly enabled: () => boolean;
  private readonly trusted: () => boolean;
  private readonly credentialPresent: () => boolean;
  private readonly listeners = new Set<() => void>();
  /** Set by a rejected key; cleared only by `retry()`. */
  private credentialInvalid = false;
  private disposed = false;

  constructor(options: LiveControllerOptions) {
    this.clock = options.clock;
    this.enabled = options.enabled;
    this.trusted = options.trusted;
    this.credentialPresent = options.credentialPresent;
  }

  gate(): LiveGateState {
    const reason = this.reason();
    return reason === undefined
      ? Object.freeze({ open: true })
      : Object.freeze({ open: false, reason });
  }

  admits(): boolean {
    return this.reason() === undefined;
  }

  refusal(): string | undefined {
    const reason = this.reason();
    return reason === undefined ? undefined : GATE_REASON_TEXT[reason];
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
      used: 0,
      limit: 0,
      reserved: 0,
    });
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
    this.notify();
  }

  /**
   * The engineer asks to try again: clears a rejected key (after the composition root reloaded
   * it), so the next eligible work may call once more.
   */
  retry(): void {
    this.credentialInvalid = false;
    this.notify();
  }

  /**
   * Wraps the Claude client the real detector uses. Each request first checks that nothing has
   * closed the gate since the analysis started (a rejected key, say); a `LiveCallError` thrown
   * by the client closes the gate as its kind says, then fails the request as before. It never
   * retries.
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
  }

  protected now(): number {
    return this.clock.now();
  }

  private reason(): LiveGateReason | undefined {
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
    return undefined;
  }

  /**
   * Whether a request of an analysis already admitted may still be sent. Unlike admission, this
   * ignores the reservation for new analyses: a running analysis already holds its own.
   */
  private sendRefusal(): LiveGateReason | undefined {
    return this.reason();
  }

  private react(error: LiveCallError): void {
    if (error.kind === 'auth' && !this.credentialInvalid) {
      this.credentialInvalid = true;
      this.notify();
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
