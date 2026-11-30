import Anthropic from '@anthropic-ai/sdk';
import dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';

import {
  CLAUDE_MAX_TOKENS,
  CLAUDE_MODEL,
  CLAUDE_PRIMING_TURNS,
  CLAUDE_TIMEOUT_MS,
} from '@/utils/claudeConfig';
import { API_KEY_NAME, resolveApiKey } from '@/utils/apiKey';

const ENV_PATH = path.join(__dirname, '..', '.env');
/** The shell's key, read before `.env` is applied, for when `.env` has none. */
const SHELL_KEY = process.env[API_KEY_NAME];

dotenv.config({ path: ENV_PATH });

/** Read fresh each time, so a key removed from `.env` isn't kept (card 15). */
function resolveKey(): string | undefined {
  let text: string | undefined;
  try {
    text = fs.readFileSync(ENV_PATH, 'utf8');
  } catch {
    // No `.env`, or unreadable: only the shell can supply a key.
  }
  return resolveApiKey(text, SHELL_KEY);
}

function applyKey(): Anthropic {
  const key = resolveKey();
  if (key === undefined) {
    delete process.env[API_KEY_NAME];
  } else {
    process.env[API_KEY_NAME] = key;
  }
  return new Anthropic({ apiKey: key });
}

let claude = applyKey();

/** Card 15: whether a key is configured; never exposes it. */
export function credentialPresent(): boolean {
  return (process.env[API_KEY_NAME] ?? '') !== '';
}

/**
 * Card 15: resolves the key again from `.env` and the shell (`.env` first) and rebuilds the
 * client, so the next call uses it. For "Retry Live Background Analysis" after a key was fixed
 * or removed.
 */
export function reloadCredential(): void {
  claude = applyKey();
}

export interface CallOptions {
  /**
   * The SDK retries rate limits and server errors by default. Card 15's background path passes
   * 0, so every billed request is one it counted; the manual command keeps the default.
   */
  readonly maxRetries?: number;
}

/** Tokens billed for one response, as the API reports them. */
export interface ClaudeUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * `signal` lets the caller cancel; the per-call timeout applies either way. When the timeout
 * ends the call, it rejects with the timeout's `TimeoutError` DOMException rather than the SDK's
 * abort error, so callers can tell a timeout from a cancellation or an API failure.
 *
 * `onUsage` (card 15A, optional) hears the tokens of every response received, before its
 * answer is parsed, since a response that fails to parse is billed too.
 */
export async function callClaude<T>(
  systemPrompt: string,
  userMessage: string,
  signal?: AbortSignal,
  onUsage?: (usage: ClaudeUsage) => void,
  options?: CallOptions,
): Promise<T> {
  const timeout = AbortSignal.timeout(CLAUDE_TIMEOUT_MS);
  let response: Anthropic.Message;
  try {
    response = await claude.messages.create(
      {
        model: CLAUDE_MODEL,
        max_tokens: CLAUDE_MAX_TOKENS,
        system: systemPrompt,
        messages: [
          ...CLAUDE_PRIMING_TURNS,
          { role: 'user', content: userMessage },
        ],
      },
      {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        ...(options?.maxRetries !== undefined && {
          maxRetries: options.maxRetries,
        }),
      },
    );
  } catch (e) {
    // The SDK reports every abort alike; the caller's own abort keeps the SDK's error.
    if (timeout.aborted && !signal?.aborted) {
      throw timeout.reason;
    }
    throw e;
  }
  onUsage?.({
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
  });

  const raw = response.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  return JSON.parse(raw) as T;
}
