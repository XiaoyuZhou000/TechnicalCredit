import { ResultCache, sha256Hex } from '@/background/cache/resultCache';
import {
  failureFromAbort,
  type Detector,
  type DetectorInput,
  type DetectorResult,
} from '@/background/detector/detector';
import type { FileSnapshot } from '@/background/events/fileEvents';
import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_QUIET_MS,
  Scheduler,
} from '@/background/scheduler/scheduler';
import {
  createFakeTimers,
  type FakeTimers,
} from '@/test/background/fakeTimers';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 15A: the timing defaults chosen from the latency evidence, verified on the fake clock
 * through a scheduler built without timing options, so the defaults themselves are in force.
 * See `measurements/ba-15a-latency.md`, "Decision".
 */

const W = 'file:///w';
const A = 'file:///w/A.java';

const OK: DetectorResult = {
  ok: true,
  output: { detectorId: 'scripted', detectorVersion: '1', findings: [] },
};

class ScriptedDetector implements Detector {
  readonly id = 'scripted';
  readonly version = '1';
  readonly calls: {
    readonly input: DetectorInput;
    resolve(r: DetectorResult): void;
  }[] = [];

  analyse(input: DetectorInput, signal: AbortSignal): Promise<DetectorResult> {
    return new Promise((resolve) => {
      this.calls.push({ input, resolve });
      signal.addEventListener(
        'abort',
        () => resolve(failureFromAbort(signal)),
        {
          once: true,
        },
      );
    });
  }
}

function snap(clock: FakeTimers, text: string, version: number): FileSnapshot {
  return {
    workspaceId: W,
    fileUri: A,
    languageId: 'java',
    version,
    content: `class A { ${text} }`,
    trigger: 'edit',
    observedAt: clock.now(),
  };
}

const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

describe('timing defaults (card 15A)', () => {
  test('are a 3 s quiet period and a 10 s cooldown', () => {
    expect(DEFAULT_QUIET_MS).toBe(3000);
    expect(DEFAULT_COOLDOWN_MS).toBe(10_000);
  });

  test('a scheduler built without timing options waits 3 s after an edit, and 10 s after a completion', async () => {
    const clock = createFakeTimers();
    const detector = new ScriptedDetector();
    const scheduler = new Scheduler({
      inner: { submit: () => undefined, closed: () => undefined },
      detector,
      cache: new ResultCache({
        store: createMemoryCacheStore(),
        now: () => clock.now(),
      }),
      hash: sha256Hex,
      log: () => undefined,
      clock,
    });

    scheduler.submit(snap(clock, 'a', 1)); // t=0
    clock.advance(DEFAULT_QUIET_MS - 1);
    expect(detector.calls).toHaveLength(0);
    clock.advance(1); // t=3 s: the quiet period is over
    expect(detector.calls).toHaveLength(1);
    detector.calls[0].resolve(OK); // completes at 3 s: cooldown until 13 s
    await settle();

    clock.advance(1000); // t=4 s: quiet until 7 s, cooldown until 13 s
    scheduler.submit(snap(clock, 'b', 2));
    clock.advance(8999); // t=12.999 s
    expect(detector.calls).toHaveLength(1);
    clock.advance(1); // t=13 s
    expect(detector.calls).toHaveLength(2);

    scheduler.dispose();
  });
});
