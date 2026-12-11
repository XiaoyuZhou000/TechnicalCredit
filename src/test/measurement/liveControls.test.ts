import * as fs from 'fs';
import * as path from 'path';

import { LiveCallError } from '@/background/live/liveErrors';
import {
  CONTROLS_REQUESTS,
  runLiveControls,
  type ControlsFixtures,
  type LiveControlsConfig,
} from '@/measurement/liveControls';
import type { UsageClient } from '@/measurement/liveSample';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { initParser } from '@/test/context/parserSetup';
import { createFakeClaude } from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 15 US6: the live controls smoke run, proven offline with a fake client before any billed
 * run: one analysis sent, a 4-type file skipped by the cap, a further one refused by the limit.
 */

beforeAll(() => {
  initParser();
});

const FIXTURE_DIR = path.join(__dirname, 'fixtures');
const read = (name: string): string =>
  fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');

const FOUR_TYPES = `package demo;

public class A {}

interface I {}

enum E { ONE }

class B {}
`;

function fixtures(): ControlsFixtures {
  return {
    oneType: read('OneA.java'),
    fourTypes: FOUR_TYPES,
    secondOneType: read('OneB.java'),
  };
}

function config(
  overrides: Partial<LiveControlsConfig> = {},
  fake = createFakeClaude(),
): { config: LiveControlsConfig; fake: ReturnType<typeof createFakeClaude> } {
  const client: UsageClient = (system, user, signal) =>
    fake.client(system, user, signal);
  return {
    fake,
    config: {
      client,
      classify: (error) => (error instanceof LiveCallError ? error : undefined),
      credentialPresent: true,
      budget: 24,
      clock: createFakeTimers(),
      fixtures: fixtures(),
      ...overrides,
    },
  };
}

describe('runLiveControls', () => {
  it('sends one paid attempt, skips the 4-type file for free, and is refused by the attempt limit after', async () => {
    const { config: c, fake } = config();

    const result = await runLiveControls(c);

    expect(result.credential).toBe('present');
    expect(result.requests).toBe(CONTROLS_REQUESTS);
    expect(fake.calls).toHaveLength(CONTROLS_REQUESTS);
    expect(
      result.steps.map((s) => [s.name, s.outcome.split(' ')[0], s.requests]),
    ).toEqual([
      ['four-types', 'skipped:too-many-types', 0],
      ['one-type', 'done', 8],
      ['over-limit', 'skipped:live-disabled', 0],
    ]);
    // The skipped 4-type file cost no attempt; the 1-type file cost the only one.
    expect(result.steps.map((s) => s.attemptsUsed)).toEqual([0, 1, 1]);
    expect(result.steps[2].gate).toBe('limit');
    expect(result.stoppedBy).toBeUndefined();
  });

  it('makes no request without a key, and reports the missing-key path', async () => {
    const { config: c, fake } = config({ credentialPresent: false });
    const result = await runLiveControls(c);
    expect(result).toEqual({
      credential: 'missing',
      steps: [],
      requests: 0,
      refused: 0,
    });
    expect(fake.calls).toHaveLength(0);
  });

  it('stops after a rate limit without retrying', async () => {
    const fake = createFakeClaude({
      abstraction: {
        kind: 'reject',
        error: new LiveCallError('rate-limit', 'Claude API 429', 1_000),
      },
    });
    const { config: c } = config({}, fake);

    const result = await runLiveControls(c);

    expect(result.stoppedBy).toBe('rate-limit');
    expect(result.steps).toHaveLength(2);
    expect(result.requests).toBeLessThanOrEqual(CONTROLS_REQUESTS);
  });

  it('refuses a budget outside 8–24 before sending anything', async () => {
    const { config: low, fake } = config({ budget: 7 });
    await expect(runLiveControls(low)).rejects.toThrow('8–24');
    await expect(
      runLiveControls(config({ budget: 25 }).config),
    ).rejects.toThrow();
    expect(fake.calls).toHaveLength(0);
  });

  it('records metadata only, never source text', async () => {
    const result = await runLiveControls(config().config);
    expect(JSON.stringify(result)).not.toContain('class');
    expect(JSON.stringify(result)).not.toContain('InvoiceTotals');
  });
});
