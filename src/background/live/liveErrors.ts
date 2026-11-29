/**
 * Card 15: why a live Claude request failed, in terms the live controller can act on. The
 * provider's own error types stay in the client adapter (`claudeErrors.ts` in `src/utils`), so core
 * code never loads the SDK.
 *
 * - `auth`: the key was rejected; the gate stays closed until the engineer retries.
 * - `rate-limit`: the provider asked for a pause, of `retryAfterMs` if it said how long.
 * - `allowance`: the account's credit or allowance is used up; closed until the engineer retries.
 * - `limit`: the extension's own usage limit refused to send the request.
 * - `other`: any other failure; it changes no gate state.
 */
export type LiveCallErrorKind =
  | 'auth'
  | 'rate-limit'
  | 'allowance'
  | 'limit'
  | 'other';

/** The longest pause a rate limit can impose, whatever the provider suggests. */
export const MAX_RETRY_AFTER_MS = 60_000;

export class LiveCallError extends Error {
  readonly kind: LiveCallErrorKind;
  /** Only for `rate-limit`, clamped to 0–`MAX_RETRY_AFTER_MS`. */
  readonly retryAfterMs?: number;

  constructor(kind: LiveCallErrorKind, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'LiveCallError';
    this.kind = kind;
    if (
      kind === 'rate-limit' &&
      retryAfterMs !== undefined &&
      Number.isFinite(retryAfterMs)
    ) {
      this.retryAfterMs = Math.min(
        Math.max(0, retryAfterMs),
        MAX_RETRY_AFTER_MS,
      );
    }
  }
}
