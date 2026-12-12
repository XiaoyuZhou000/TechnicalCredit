import * as fs from 'fs';
import * as path from 'path';

import {
  MAX_TRACE_BUDGET,
  runLiveTraces,
  type LiveTraceConfig,
  type LiveTraceResult,
} from '@/measurement/liveTraces';
import type { UsageClient } from '@/measurement/liveSample';
import { TRACES } from '@/measurement/traces';
import { SYSTEM_PROMPT } from '@/prompts/systemPrompt';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { initParser } from '@/test/context/parserSetup';
import { createFakeClaude, type Script } from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 15A, review of PR #19: the live trace harness, proven offline with a fake client and the
 * fake clock before any billed run. It replays a trace through the real scheduler and real
 * detector per candidate cooldown, within a hard request budget.
 */

beforeAll(() => {
  initParser();
});

const FIXTURE = {
  name: 'OneA.java',
  content: fs.readFileSync(
    path.join(__dirname, 'fixtures', 'OneA.java'),
    'utf8',
  ),
};

const RECORDED = TRACES.find((t) => t.name === 'recorded-f5');
if (RECORDED === undefined) {
  throw new Error('recorded-f5 trace missing');
}

/** The test moves the clock in 100 ms steps, so a result lands up to one step late. */
function expectWithinStep(
  pauses: readonly { readonly toCurrentMs: number | null }[],
  expected: readonly number[],
): void {
  expect(pauses).toHaveLength(expected.length);
  pauses.forEach((pause, i) => {
    expect(pause.toCurrentMs).not.toBeNull();
    const ms = pause.toCurrentMs ?? 0;
    expect(ms).toBeGreaterThanOrEqual(expected[i]);
    expect(ms).toBeLessThanOrEqual(expected[i] + 200);
  });
}

/** Runs the harness while moving the fake clock on, until it finishes. */
async function drive(
  overrides: Partial<LiveTraceConfig> & { script?: Script } = {},
): Promise<{ result: LiveTraceResult; calls: number }> {
  const timers = createFakeTimers();
  const claude = createFakeClaude(overrides.script ?? {});
  const client: UsageClient = (system, user, signal, onUsage) => {
    onUsage({ inputTokens: 100, outputTokens: 20 });
    return claude.client(system, user, signal);
  };
  let result: LiveTraceResult | undefined;
  let failure: unknown;
  runLiveTraces({
    trace: RECORDED as NonNullable<typeof RECORDED>,
    cooldownsMs: [10_000, 30_000],
    quietMs: 3000,
    fixture: FIXTURE,
    client,
    budget: { requests: 56 },
    clock: timers,
    monotonic: () => timers.now(),
    environment: { os: 'test', node: 'v0', model: 'test', date: '2026-11-28' },
    runId: 'test',
    settleMs: 60_000,
    ...overrides,
  }).then(
    (r) => {
      result = r;
    },
    (e: unknown) => {
      failure = e;
    },
  );
  for (
    let i = 0;
    i < 20_000 && result === undefined && failure === undefined;
    i++
  ) {
    timers.advance(100);
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (failure !== undefined) {
    throw failure;
  }
  if (result === undefined) {
    throw new Error('the harness never finished');
  }
  return { result, calls: claude.calls.length };
}

describe('runLiveTraces with a fake client', () => {
  /*
   * With an instant detector, every pause on recorded-f5 is served 3 s after it (the quiet
   * period): orig at 0 s, c1 at 19.1 s (the 10 s cooldown from the 3 s settle is long over), and
   * c2 at 55.4 s. Three calls, 24 requests per cooldown.
   */
  test('replays the trace once per cooldown and measures each pause', async () => {
    const { result, calls } = await drive();

    expect(result.stoppedBy).toBeUndefined();
    expect(result.constructs).toBe(1);
    expect(result.runs.map((r) => r.cooldownMs)).toEqual([10_000, 30_000]);
    const [ten] = result.runs;
    expect(ten).toMatchObject({
      calls: 3,
      requests: 24,
      inputTokens: 2400,
      outputTokens: 480,
      served: 3,
      incomplete: false,
    });
    expectWithinStep(ten.pauses, [3000, 3000, 3000]);
    expect(result.used.requests).toBe(calls);
  });

  /*
   * At 30 s, c1 (19.1 s) waits for the cooldown from orig's settle at 3 s: until 33 s, so
   * 13.9 s. c2 (55.4 s) waits for the cooldown from c1's settle at about 33 s: until about
   * 63 s, so about 7.6 s.
   */
  test('a 30 s cooldown delays the pauses that follow a recent call', async () => {
    const { result } = await drive();

    expectWithinStep(result.runs[1].pauses, [3000, 13_935, 7600]);
  });

  test('never sends a request past the budget', async () => {
    const { result, calls } = await drive({ budget: { requests: 12 } });

    expect(calls).toBeLessThanOrEqual(12);
    expect(result.stoppedBy).toBe('budget');
  });

  test('stops on a rate limit, with no retry', async () => {
    const limited = Object.assign(new Error('rate limited'), { status: 429 });
    const { result, calls } = await drive({
      script: { abstraction: { kind: 'reject', error: limited } },
    });

    expect(result.stoppedBy).toBe('rate-limit');
    expect(result.runs).toHaveLength(1);
    expect(calls).toBeLessThanOrEqual(8);
  });

  test('refuses a budget above the maximum before any call', async () => {
    await expect(
      drive({ budget: { requests: MAX_TRACE_BUDGET + 1 } }),
    ).rejects.toThrow(/budget/);
  });

  test('records no source, prompt or key', async () => {
    const text = JSON.stringify((await drive()).result);

    expect(text).not.toContain('InvoiceTotals');
    expect(text).not.toContain(SYSTEM_PROMPT.slice(0, 40));
    expect(text).not.toContain('ANTHROPIC_API_KEY');
  });
});
