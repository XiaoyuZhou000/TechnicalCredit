import {
  failureFromAbort,
  type DetectorFailure,
} from '@/background/detector/detector';
import type { TCResult } from '@/comment/tcResult';
import type { TcContext } from '@/context/buildContext';
import type { DependencyContext } from '@/context/dependencyContext/types';
import type { AdrSummary } from '@/context/findAdrs';
import { resolveAdrId } from '@/context/resolveAdrId';
import {
  parseAdrAnswer,
  parseHeuristicAnswer,
  type AnswerCheck,
} from '@/detection/validateAnswer';
import { ADR_SYSTEM_PROMPT, createAdrUserPrompt } from '@/prompts/adrPrompt';
import {
  createHeuristicPrompt,
  HEURISTIC_CATEGORIES,
} from '@/prompts/heuristics';
import { SYSTEM_PROMPT } from '@/prompts/systemPrompt';
import { createUserPrompt } from '@/prompts/userPrompts';

/**
 * Sends one prompt and resolves with the parsed JSON answer. Injected, so the core never loads
 * the SDK: the extension binds `callClaude`, and tests bind a fake. A client that gives up on its
 * own deadline rejects with a `TimeoutError` DOMException, as `AbortSignal.timeout` does.
 */
export type ClaudeClient = (
  systemPrompt: string,
  userMessage: string,
  signal: AbortSignal,
) => Promise<unknown>;

export interface DetectionRequest {
  readonly context: TcContext;
  /** Found by the caller; may be empty, which skips ADR matching. */
  readonly adrs: readonly AdrSummary[];
  /**
   * Card 20: one-hop context for the heuristic prompts only. Absent, every prompt is exactly the
   * single-file prompt.
   */
  readonly dependencies?: DependencyContext;
}

/** The service always makes its calls, so it never skips; only a `Detector` does (card 14). */
export type DetectionFailure = Exclude<DetectorFailure, { kind: 'skipped' }>;

/** Never a rejection: failures use card 10's vocabulary, so a `Detector` can return them as is. */
export type DetectionOutcome =
  | { readonly ok: true; readonly findings: readonly TCResult[] }
  | { readonly ok: false; readonly failure: DetectionFailure };

/** A failed call or unusable answer, named by its step. */
class StepFailure extends Error {
  constructor(step: string, reason: string) {
    super(`${step}: ${reason}`);
  }
}

function reasonOf(error: unknown): string {
  // V8's JSON.parse messages quote the answer, which can echo the analysed source.
  if (error instanceof SyntaxError) {
    return 'the answer is not valid JSON';
  }
  return error instanceof Error ? error.message : String(error);
}

/** How a client reports its own per-call timeout: the reason of an `AbortSignal.timeout`. */
function isTimeoutError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'TimeoutError';
}

const ABORTED = Symbol('aborted');

/** The caller's abort as an outcome: `timeout` when the reason is a timeout, else `cancelled`. */
function abortOutcome(signal: AbortSignal): DetectionOutcome {
  const result = failureFromAbort(signal);
  // failureFromAbort never succeeds; the fallback only narrows the type.
  return {
    ok: false,
    failure: result.ok ? { kind: 'cancelled' } : result.failure,
  };
}

async function ask<T>(
  step: string,
  call: () => Promise<unknown>,
  parse: (answer: unknown) => AnswerCheck<T>,
): Promise<T> {
  let answer: unknown;
  try {
    // The executor turns a client that throws synchronously into a rejected call.
    answer = await new Promise<unknown>((resolve) => resolve(call()));
  } catch (e) {
    if (isTimeoutError(e)) {
      throw e;
    }
    throw new StepFailure(step, reasonOf(e));
  }
  const check = parse(answer);
  if (!check.ok) {
    throw new StepFailure(step, check.problem);
  }
  return check.value;
}

/**
 * Card 13: Technical Credit detection for one construct, shared by the manual command and the
 * future background detector. Makes exactly the calls the manual command made before card 13:
 * one per heuristic category, then one ADR-matching call per candidate when ADRs exist. Any
 * failed call fails the whole run. Findings follow `HEURISTIC_CATEGORIES` order.
 *
 * Once `signal` aborts, no further call starts and the outcome is `cancelled` or `timeout`, even
 * if the client ignores the signal: each phase races the abort. A call that rejects with a
 * `TimeoutError` DOMException (the client's own per-call timeout) makes the outcome `timeout`. A
 * failure aborts the calls still in flight, since the run has already failed.
 */
export async function detectTechnicalCredit(
  request: DetectionRequest,
  client: ClaudeClient,
  signal: AbortSignal,
): Promise<DetectionOutcome> {
  if (signal.aborted) {
    return abortOutcome(signal);
  }
  const run = new AbortController();
  const callSignal = AbortSignal.any([signal, run.signal]);
  let onAbort = (): void => {};
  // Resolves rather than rejects, so an abort after the run settles is never unhandled.
  const aborted = new Promise<typeof ABORTED>((resolve) => {
    onAbort = () => resolve(ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const phase = <T>(work: Promise<T>): Promise<T | typeof ABORTED> =>
    Promise.race([work, aborted]);

  try {
    // Card 20: context reaches the heuristic prompt only; ADR matching is unchanged.
    const userPrompt = createUserPrompt(request.context, request.dependencies);
    const answers = await phase(
      Promise.all(
        HEURISTIC_CATEGORIES.map((category) =>
          ask(
            `heuristic "${category}"`,
            () =>
              client(
                `${SYSTEM_PROMPT}\n\n${createHeuristicPrompt(category)}`,
                userPrompt,
                callSignal,
              ),
            parseHeuristicAnswer,
          ),
        ),
      ),
    );
    if (answers === ABORTED) {
      return abortOutcome(signal);
    }
    const candidates = answers.filter((a): a is TCResult => a !== null);
    if (candidates.length === 0 || request.adrs.length === 0) {
      return { ok: true, findings: candidates };
    }

    if (signal.aborted) {
      return abortOutcome(signal);
    }
    const adrs = [...request.adrs];
    const findings = await phase(
      Promise.all(
        candidates.map(async (finding) => ({
          ...finding,
          // An id the model made up would point readers at an ADR that doesn't exist.
          adr: resolveAdrId(
            await ask(
              `ADR matching for "${finding.category}"`,
              () =>
                client(
                  ADR_SYSTEM_PROMPT,
                  createAdrUserPrompt(finding, adrs),
                  callSignal,
                ),
              parseAdrAnswer,
            ),
            adrs,
          ),
        })),
      ),
    );
    if (findings === ABORTED) {
      return abortOutcome(signal);
    }
    return { ok: true, findings };
  } catch (e) {
    // A call that honoured the caller's abort rejects; that is a cancellation, not a failure.
    if (signal.aborted) {
      return abortOutcome(signal);
    }
    if (isTimeoutError(e)) {
      return { ok: false, failure: { kind: 'timeout' } };
    }
    const message =
      e instanceof StepFailure ? e.message : `detection: ${reasonOf(e)}`;
    return { ok: false, failure: { kind: 'failed', message } };
  } finally {
    run.abort();
    signal.removeEventListener('abort', onAbort);
  }
}
