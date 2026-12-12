import type { ClaudeClient } from '@/detection/detectTechnicalCredit';

/**
 * Card 15A: the one place a live measurement reaches Claude. It counts every request, refuses
 * any request past the budget before it is sent, records token usage, and refuses everything
 * after a rate limit, so nothing is retried.
 */

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** `callClaude`'s shape, with its optional usage callback required. */
export type UsageClient = (
  systemPrompt: string,
  userMessage: string,
  signal: AbortSignal,
  onUsage: (usage: TokenUsage) => void,
) => Promise<unknown>;

/** Running totals; read them before and after a run for that run's share. */
export interface BudgetState {
  sent: number;
  refused: number;
  rateLimited: boolean;
  /** Set by the harness once it decides to stop: every later request is refused unsent. */
  halted: boolean;
  inputTokens: number;
  outputTokens: number;
  /** Responses that reported usage. */
  usageReports: number;
}

class BudgetError extends Error {
  constructor() {
    super('live measurement budget exhausted: request refused');
  }
}

class RateLimitedError extends Error {
  constructor() {
    super('live measurement stopped: request refused');
  }
}

export function isRateLimit(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    error.status === 429
  );
}

export function createBudgetClient(
  inner: UsageClient,
  maxRequests: number,
): { readonly client: ClaudeClient; readonly state: BudgetState } {
  const state: BudgetState = {
    sent: 0,
    refused: 0,
    rateLimited: false,
    halted: false,
    inputTokens: 0,
    outputTokens: 0,
    usageReports: 0,
  };
  const client: ClaudeClient = (systemPrompt, userMessage, signal) => {
    if (state.rateLimited || state.halted) {
      state.refused++;
      return Promise.reject(new RateLimitedError());
    }
    if (state.sent >= maxRequests) {
      state.refused++;
      return Promise.reject(new BudgetError());
    }
    state.sent++;
    return inner(systemPrompt, userMessage, signal, (usage) => {
      state.usageReports++;
      state.inputTokens += usage.inputTokens;
      state.outputTokens += usage.outputTokens;
    }).catch((error: unknown) => {
      if (isRateLimit(error)) {
        state.rateLimited = true;
      }
      throw error;
    });
  };
  return { client, state };
}
