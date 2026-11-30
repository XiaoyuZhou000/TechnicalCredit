import { APIError, APIUserAbortError } from '@anthropic-ai/sdk';

import { LiveCallError } from '@/background/live/liveErrors';
import { classifyClaudeError } from '@/utils/claudeErrors';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 15 (ARCHITECTURE.md, "Live usage controls (card 15)", rule 6): the SDK's errors mapped to what the live controller acts on. Built with
 * the SDK's own `APIError.generate`, as the client does on a real response; no client, no key.
 */

function apiError(
  status: number,
  type: string,
  headers: Record<string, string> = {},
  message = 'provider message',
): APIError {
  return APIError.generate(
    status,
    { type: 'error', error: { type, message } },
    message,
    new Headers(headers),
  );
}

function classify(error: unknown): LiveCallError | undefined {
  return classifyClaudeError(error);
}

describe('classifyClaudeError', () => {
  it('treats a rejected key (401) and a forbidden key (403) as auth', () => {
    expect(classify(apiError(401, 'authentication_error'))?.kind).toBe('auth');
    expect(classify(apiError(403, 'permission_error'))?.kind).toBe('auth');
  });

  it('reads a rate limit with its retry-after, in seconds or milliseconds, capped at 60 s', () => {
    const seconds = classify(
      apiError(429, 'rate_limit_error', { 'retry-after': '12' }),
    );
    expect(seconds?.kind).toBe('rate-limit');
    expect(seconds?.retryAfterMs).toBe(12_000);

    expect(
      classify(apiError(429, 'rate_limit_error', { 'retry-after-ms': '1500' }))
        ?.retryAfterMs,
    ).toBe(1_500);
    expect(
      classify(apiError(429, 'rate_limit_error', { 'retry-after': '600' }))
        ?.retryAfterMs,
    ).toBe(60_000);
  });

  it('leaves the wait unknown when retry-after is missing or unreadable', () => {
    expect(
      classify(apiError(429, 'rate_limit_error'))?.retryAfterMs,
    ).toBeUndefined();
    expect(
      classify(
        apiError(429, 'rate_limit_error', {
          'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT',
        }),
      )?.retryAfterMs,
    ).toBeUndefined();
  });

  it('treats a billing error, or a 400 about the credit balance, as an exhausted allowance', () => {
    expect(classify(apiError(400, 'billing_error'))?.kind).toBe('allowance');
    expect(classify(apiError(402, 'billing_error'))?.kind).toBe('allowance');
    expect(
      classify(
        apiError(
          400,
          'invalid_request_error',
          {},
          'Your credit balance is too low to access the Anthropic API.',
        ),
      )?.kind,
    ).toBe('allowance');
  });

  it('treats other API errors as other', () => {
    expect(classify(apiError(500, 'api_error'))?.kind).toBe('other');
    expect(classify(apiError(529, 'overloaded_error'))?.kind).toBe('other');
    expect(classify(apiError(400, 'invalid_request_error'))?.kind).toBe(
      'other',
    );
  });

  it('leaves aborts, timeouts and non-SDK errors alone', () => {
    expect(classify(new APIUserAbortError())).toBeUndefined();
    expect(
      classify(new DOMException('timed out', 'TimeoutError')),
    ).toBeUndefined();
    expect(classify(new Error('plain'))).toBeUndefined();
    expect(classify('not an error')).toBeUndefined();
  });

  it('never carries the provider message, which could quote a request', () => {
    const error = classify(
      apiError(
        401,
        'authentication_error',
        {},
        'invalid x-api-key sk-ant-SECRET',
      ),
    );
    expect(error?.message).not.toContain('SECRET');
    expect(error?.message).toBe('Claude API 401 authentication_error');
  });
});
