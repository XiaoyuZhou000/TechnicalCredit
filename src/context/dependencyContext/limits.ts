/** Card 20: the bounds of one analysis's dependency context (clarification Q3). */
export interface ContextLimits {
  /** Dependency files summarised per analysis; later ones are omitted as `file-limit`. */
  readonly maxFiles: number;
  /** Characters per summary; longer ones drop whole lines from the end. */
  readonly maxSummaryChars: number;
  /** Characters across all summaries; one that doesn't fit is omitted as `budget`. */
  readonly maxTotalChars: number;
}

/**
 * About 1,500 tokens per analysis prompt at four characters a token. Each heuristic call carries
 * it, so the total bounds what one-hop scope adds to a construct's cost.
 */
export const DEFAULT_CONTEXT_LIMITS: ContextLimits = Object.freeze({
  maxFiles: 8,
  maxSummaryChars: 1500,
  maxTotalChars: 6000,
});

function positive(name: keyof ContextLimits, value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(
      `${name} must be a positive whole number, got ${value}`,
    );
  }
  return value;
}

/** The defaults with any overrides, validated; throws a `RangeError` naming the bad field. */
export function contextLimits(
  overrides: Partial<ContextLimits> = {},
): ContextLimits {
  const limits = { ...DEFAULT_CONTEXT_LIMITS, ...overrides };
  positive('maxFiles', limits.maxFiles);
  positive('maxSummaryChars', limits.maxSummaryChars);
  positive('maxTotalChars', limits.maxTotalChars);
  if (limits.maxSummaryChars > limits.maxTotalChars) {
    throw new RangeError(
      `maxSummaryChars (${limits.maxSummaryChars}) must not exceed maxTotalChars (${limits.maxTotalChars})`,
    );
  }
  return Object.freeze(limits);
}
