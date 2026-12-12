import { sha256Hex } from '@/background/cache/resultCache';
import { currentFingerprintInputs } from '@/background/detector/fingerprint';
import { DEFAULT_CONTEXT_LIMITS } from '@/context/dependencyContext/limits';
import {
  CONTEXT_LOGIC_REVISION,
  CONTEXT_VERSION,
  CONTEXT_VERSION_SAMPLE,
  contextVersionOf,
} from '@/context/dependencyContext/version';
import {
  A_URI,
  B_URI,
  HASH,
  W,
  harness,
  has,
  ok,
  selectionFor,
  settle,
  snapshot,
} from '@/test/background/fingerprintScheduler';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';

/**
 * Card 21 US5 (FR-006, FR-007, clarification Q4): the context version moves with the limits,
 * the logic revision and the prompt section's wording, never with the detector version, and
 * invalidates context results only.
 */

const BASE = {
  revision: CONTEXT_LOGIC_REVISION,
  limits: DEFAULT_CONTEXT_LIMITS,
  sample: CONTEXT_VERSION_SAMPLE,
};

describe('the context version (US5)', () => {
  it('is pinned (US5.1)', () => {
    expect(CONTEXT_VERSION).toMatch(/^ctx-[0-9a-f]{16}$/);
    expect(CONTEXT_VERSION).toBe(contextVersionOf(BASE));
    expect(CONTEXT_VERSION).toMatchSnapshot();
  });

  it.each([
    [
      'a limit',
      { ...BASE, limits: { ...DEFAULT_CONTEXT_LIMITS, maxFiles: 9 } },
    ],
    ['the logic revision', { ...BASE, revision: CONTEXT_LOGIC_REVISION + 1 }],
    [
      'the section text',
      { ...BASE, sample: { ...CONTEXT_VERSION_SAMPLE, partial: false } },
    ],
  ])('moves when %s changes (US5.1)', (_, inputs) => {
    expect(contextVersionOf(inputs)).not.toBe(CONTEXT_VERSION);
  });

  it('is not part of the detector version', () => {
    expect(JSON.stringify(currentFingerprintInputs())).not.toContain(
      CONTEXT_VERSION,
    );
  });

  it('makes a one-hop lookup miss while a single-file lookup for the same A still hits (US5.2)', async () => {
    const text = 'class A {}';
    const shared = createMemoryCacheStore();
    const before = selectionFor(text, [[B_URI, HASH.B1]]);

    // Store one result with context and one without, under today's context version.
    const oneHop = harness(() => before, { store: shared });
    oneHop.scheduler.submit(snapshot(text));
    oneHop.detector.calls[0]?.resolve(ok());
    await settle();
    const single = harness(() => undefined, { store: shared });
    single.scheduler.submit(snapshot(text, { version: 2, observedAt: 1 }));
    single.detector.calls[0]?.resolve(ok());
    await settle();

    // A new context version: the same selection now has another fingerprint.
    const after = {
      ...before,
      fingerprint: sha256Hex(`${before.fingerprint} under another version`),
    };
    const nextOneHop = harness(() => after, { store: shared });
    nextOneHop.scheduler.submit(snapshot(text, { version: 3, observedAt: 2 }));
    expect(nextOneHop.detector.calls).toHaveLength(1);

    const nextSingle = harness(() => undefined, { store: shared });
    nextSingle.scheduler.submit(
      snapshot(text, { version: 4, trigger: 'open', observedAt: 3 }),
    );
    await settle();
    expect(nextSingle.detector.calls).toHaveLength(0);
    expect(has(nextSingle.lines, 'cache hit')).toBe(true);
    nextSingle.scheduler.closed({
      workspaceId: W,
      fileUri: A_URI,
      observedAt: 4,
    });
  });
});
