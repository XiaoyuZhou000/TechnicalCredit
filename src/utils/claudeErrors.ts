import { APIError } from '@anthropic-ai/sdk';

import { LiveCallError } from '@/background/live/liveErrors';

/** Reads `retry-after-ms`, then `retry-after` in seconds; an HTTP date is left unknown. */
function retryAfterMs(headers: Headers | undefined): number | undefined {
  const ms = Number(headers?.get('retry-after-ms') ?? Number.NaN);
  if (Number.isFinite(ms) && ms >= 0) {
    return ms;
  }
  const seconds = Number(headers?.get('retry-after') ?? Number.NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

function isAllowance(error: APIError): boolean {
  if (error.type === 'billing_error' || error.status === 402) {
    return true;
  }
  return error.status === 400 && /credit balance/i.test(error.message);
}

/**
 * Card 15 (ARCHITECTURE.md, "Live usage controls (card 15)", rule 6): maps an SDK error to
 * what the live controller acts on, so core code never loads the SDK. Aborts, timeouts, connection failures and non-SDK errors are left alone
 * (`undefined`), so the detection service still tells a cancellation or timeout apart. The
 * message names only the status and type: the provider's own text can quote the request.
 */
export function classifyClaudeError(error: unknown): LiveCallError | undefined {
  if (!(error instanceof APIError) || error.status === undefined) {
    return undefined;
  }
  const message = `Claude API ${error.status}${error.type === null ? '' : ` ${error.type}`}`;
  if (error.status === 401 || error.status === 403) {
    return new LiveCallError('auth', message);
  }
  if (error.status === 429) {
    return new LiveCallError(
      'rate-limit',
      message,
      retryAfterMs(error.headers),
    );
  }
  if (isAllowance(error)) {
    return new LiveCallError('allowance', message);
  }
  return new LiveCallError('other', message);
}
