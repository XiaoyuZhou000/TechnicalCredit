import * as fs from 'fs';
import * as path from 'path';

import type { UsageClient } from '@/measurement/budgetClient';
import {
  MAX_ONE_HOP_BUDGET,
  ONE_HOP_REQUESTS,
  runLiveOneHop,
  type LiveOneHopConfig,
  type LiveOneHopResult,
  type OneHopFixtures,
} from '@/measurement/liveOneHop';
import { flush } from '@/test/background/endToEndHarness';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { initParser } from '@/test/context/parserSetup';
import { HEURISTIC_CATEGORIES } from '@/prompts/heuristics';
import {
  answer,
  candidate,
  createFakeClaude,
  type FakeClaude,
} from '@/test/detection/fakeClaude';
import { classifyClaudeError } from '@/utils/claudeErrors';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * MFTC-24 (clarification Q1): the approved live one-hop run, proven offline with a fake client
 * and the fake clock before any billed run (contract "Offline proof").
 */

beforeAll(() => {
  initParser();
});

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'onehop');
const read = (name: string): string =>
  fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');

function fixtures(): OneHopFixtures {
  return {
    a: read('Checkout.java'),
    b: read('Cart.java'),
    bEdited: read('CartEdited.java'),
  };
}

function setup(
  overrides: Partial<LiveOneHopConfig> = {},
  fake: FakeClaude = createFakeClaude({
    abstraction: answer(candidate('abstraction')),
  }),
) {
  const clock = createFakeTimers();
  const client: UsageClient = (system, user, signal) =>
    fake.client(system, user, signal);
  const config: LiveOneHopConfig = {
    client,
    classify: classifyClaudeError,
    credentialPresent: true,
    budget: ONE_HOP_REQUESTS,
    clock,
    fixtures: fixtures(),
    ...overrides,
  };
  /** Runs the live flow, advancing the fake clock until it settles. */
  const run = async (): Promise<LiveOneHopResult> => {
    let settled: LiveOneHopResult | undefined;
    let failed: unknown;
    let done = false;
    runLiveOneHop(config).then(
      (result) => {
        settled = result;
        done = true;
      },
      (error: unknown) => {
        failed = error;
        done = true;
      },
    );
    for (let ms = 0; !done && ms < 400_000; ms += 100) {
      clock.advance(100);
      await flush(5);
    }
    if (failed !== undefined) {
      throw failed;
    }
    if (settled === undefined) {
      throw new Error('the live run never settled');
    }
    return settled;
  };
  return { fake, run, clock };
}

describe('the live one-hop run, offline (MFTC-24 US7)', () => {
  it('sends exactly 16 requests, 8 per step, every one carrying the dependency section', async () => {
    const { fake, run } = setup();
    const result = await run();

    expect(result.credential).toBe('present');
    expect(result.stoppedBy).toBeUndefined();
    expect(result.requests).toBe(ONE_HOP_REQUESTS);
    expect(fake.calls).toHaveLength(ONE_HOP_REQUESTS);
    expect(result.steps.map((s) => s.name)).toEqual([
      'first-analysis',
      'after-b-change',
    ]);
    for (const step of result.steps) {
      expect(step.requests).toBe(HEURISTIC_CATEGORIES.length);
      expect(step.contextSent).toBe(true);
      expect(step.dependencies.count).toBe(1);
      expect(step.dependencies.chars).toBeGreaterThan(0);
      expect(step.outcome).toBe('done 1 findings');
      expect(step.fingerprintPrefix).toMatch(/^[0-9a-f]{8}$/);
    }
    for (const call of fake.calls) {
      expect(call.user).toContain('Dependency context (read-only;');
    }
    // The second step's input is B after the edit, so A's fingerprint differs.
    const [first, second] = result.steps;
    expect(first?.fingerprintPrefix).not.toBe(second?.fingerprintPrefix);
    expect(fake.calls.at(-1)?.user).toContain('totalBeforeTaxCents');
  });

  it.each([ONE_HOP_REQUESTS - 1, MAX_ONE_HOP_BUDGET + 1, 16.5])(
    'refuses a budget of %s before sending anything',
    async (budget) => {
      const { fake } = setup();
      await expect(
        runLiveOneHop({
          client: (system, user, signal) => fake.client(system, user, signal),
          classify: classifyClaudeError,
          credentialPresent: true,
          budget,
          clock: createFakeTimers(),
          fixtures: fixtures(),
        }),
      ).rejects.toThrow('live one-hop budget must be 16–24 requests');
      expect(fake.calls).toEqual([]);
    },
  );

  it('sends nothing without a credential', async () => {
    const { fake, run } = setup({ credentialPresent: false });
    const result = await run();
    expect(result).toEqual({
      credential: 'missing',
      budget: ONE_HOP_REQUESTS,
      steps: [],
      requests: 0,
    });
    expect(fake.calls).toEqual([]);
  });

  it('stops at the first 429 with 1 request sent and no retry', async () => {
    const fake = createFakeClaude();
    let sent = 0;
    const client: UsageClient = () => {
      sent++;
      return Promise.reject(
        Object.assign(new Error('rate limited'), { status: 429 }),
      );
    };
    const { run } = setup({ client }, fake);
    const result = await run();
    expect(sent).toBe(1);
    expect(result.requests).toBe(1);
    expect(result.stoppedBy).toBe('rate-limit');
    expect(result.steps.map((s) => s.name)).toEqual(['first-analysis']);
  });

  it('records metadata only: no fixture text, member name or finding', async () => {
    const { run } = setup();
    const json = JSON.stringify(await run());
    for (const text of [
      'itemCount',
      'subtotalCents',
      'totalBeforeTaxCents',
      'payableCents',
      'return cents',
      'Cart',
      'Checkout',
      'benefit',
    ]) {
      expect(json).not.toContain(text);
    }
  });
});
