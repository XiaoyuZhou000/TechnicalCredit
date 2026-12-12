import { ResultCache, sha256Hex } from '@/background/cache/resultCache';
import {
  failureFromAbort,
  type Detector,
  type DetectorFinding,
  type DetectorInput,
  type DetectorResult,
} from '@/background/detector/detector';
import type { FileSnapshot } from '@/background/events/fileEvents';
import {
  Scheduler,
  type DeliveredResult,
} from '@/background/scheduler/scheduler';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 17 (ARCHITECTURE.md, "Background suggestions (card 17)"): the scheduler delivers every
 * successful result and every cache hit through one callback, and holds a file's background
 * analysis while it has pending previews.
 */

const W = 'file:///w';
const A_URI = `${W}/A.java`;
const SECRET = 'SECRET_BODY_17';

function snap(text: string, version = 1, fileUri = A_URI): FileSnapshot {
  return {
    workspaceId: W,
    fileUri,
    languageId: 'java',
    version,
    content: `class A { ${SECRET} ${text} }`,
    trigger: 'edit',
    observedAt: 0,
  };
}

interface Call {
  readonly input: DetectorInput;
  resolve(result: DetectorResult): void;
}

class ScriptedDetector implements Detector {
  readonly id = 'scripted';
  readonly version = '1';
  readonly calls: Call[] = [];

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

function findingsAt(lines: number[]): DetectorFinding[] {
  return lines.map((line) => ({
    line,
    result: {
      is_tc_candidate: true,
      category: 'modularity',
      benefit: 'b',
      conditions: 'c',
      signals: ['s'],
      not_tc_reason: null,
    },
  }));
}

function ok(lines: number[]): DetectorResult {
  return {
    ok: true,
    output: {
      detectorId: 'scripted',
      detectorVersion: '1',
      findings: findingsAt(lines),
    },
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function setup(
  options: { quietMs?: number; onDelivery?: (d: DeliveredResult) => void } = {},
) {
  const detector = new ScriptedDetector();
  const timers = createFakeTimers();
  const lines: string[] = [];
  const delivered: DeliveredResult[] = [];
  const cache = new ResultCache({
    store: createMemoryCacheStore(),
    now: () => 0,
  });
  const scheduler = new Scheduler({
    inner: { submit: () => {}, closed: () => {} },
    detector,
    cache,
    hash: sha256Hex,
    log: (line) => lines.push(line),
    clock: timers,
    quietMs: options.quietMs ?? 0,
    cooldownMs: 0,
    maxConcurrent: 2,
    onDelivery: options.onDelivery ?? ((d) => delivered.push(d)),
  });
  return { scheduler, detector, cache, lines, delivered, timers };
}

describe('result delivery (card 17)', () => {
  it('delivers a successful result with its full identity and the analysed content', async () => {
    const { scheduler, detector, delivered } = setup();
    const a = snap('a');
    scheduler.submit(a);
    detector.calls[0].resolve(ok([0]));
    await settle();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toEqual({
      workspaceId: W,
      fileUri: A_URI,
      contentHash: sha256Hex(a.content),
      content: a.content,
      detectorId: 'scripted',
      detectorVersion: '1',
      findings: findingsAt([0]),
      source: 'detector',
      // Card 25: no context hook, so the analysis was single-file.
      mode: 'single-file',
    });
  });

  it('delivers a cache hit the same way, with no detector call', async () => {
    const first = setup();
    const a = snap('a');
    first.scheduler.submit(a);
    first.detector.calls[0].resolve(ok([0, 3]));
    await settle();

    // Same cache, as after a restart: a new scheduler answers from it.
    const delivered: DeliveredResult[] = [];
    const detector = new ScriptedDetector();
    const scheduler = new Scheduler({
      inner: { submit: () => {}, closed: () => {} },
      detector,
      cache: first.cache,
      hash: sha256Hex,
      log: () => {},
      clock: createFakeTimers(),
      quietMs: 0,
      cooldownMs: 0,
      onDelivery: (d) => delivered.push(d),
    });
    scheduler.submit(a);

    expect(detector.calls).toHaveLength(0);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ source: 'cache', content: a.content });
    expect(delivered[0].findings.map((f) => f.line)).toEqual([0, 3]);
  });

  it('delivers nothing for a failure or a skip', async () => {
    const { scheduler, detector, delivered } = setup();
    scheduler.submit(snap('a'));
    detector.calls[0].resolve({
      ok: false,
      failure: { kind: 'failed', message: 'x' },
    });
    await settle();
    scheduler.submit(snap('b', 2));
    detector.calls[1].resolve({
      ok: false,
      failure: { kind: 'skipped', reason: 'syntax-errors' },
    });
    await settle();
    expect(delivered).toHaveLength(0);
  });

  it('still delivers a stale success: the reader decides what is current', async () => {
    const { scheduler, detector, delivered } = setup();
    scheduler.submit(snap('a', 1));
    scheduler.submit(snap('b', 2));
    detector.calls[0].resolve(ok([0]));
    await settle();
    expect(delivered[0].contentHash).toBe(sha256Hex(snap('a').content));
  });

  it('logs and ignores a throwing delivery listener', async () => {
    const { scheduler, detector, lines } = setup({
      onDelivery: () => {
        throw new Error('listener failed');
      },
    });
    scheduler.submit(snap('a'));
    detector.calls[0].resolve(ok([0]));
    await settle();
    expect(
      lines.some((l) => l.includes('delivery listener error: listener failed')),
    ).toBe(true);
    expect(lines.every((l) => !l.includes(SECRET))).toBe(true);
  });
});

describe('holding a file while it has pending previews (card 17)', () => {
  it('analyses nothing while held, keeping only the latest content, with no timer', async () => {
    const { scheduler, detector, timers } = setup({ quietMs: 3_000 });
    scheduler.holdForLabeling(W, A_URI);
    scheduler.submit(snap('one', 1));
    scheduler.submit(snap('two', 2));
    timers.advance(10_000);

    expect(detector.calls).toHaveLength(0);
    expect(timers.pendingCount).toBe(0);
    expect(scheduler.fileState(W, A_URI)).toMatchObject({
      pending: { version: 2 },
      waitingFor: 'labeling',
    });
  });

  it('runs exactly one analysis of the latest content on release, through the usual rules', async () => {
    const { scheduler, detector, timers } = setup({ quietMs: 3_000 });
    scheduler.holdForLabeling(W, A_URI);
    scheduler.submit(snap('one', 1));
    const latest = snap('two', 2);
    scheduler.submit(latest);

    scheduler.releaseFromLabeling(W, A_URI);
    expect(detector.calls).toHaveLength(0);
    // The quiet period still applies, from the last change.
    timers.advance(3_000);

    expect(detector.calls.map((c) => c.input.content)).toEqual([
      latest.content,
    ]);
  });

  it('restarts the quiet period on release, so the edit that removes a dismissed preview is what runs', async () => {
    const { scheduler, detector, timers } = setup({ quietMs: 3_000 });
    scheduler.holdForLabeling(W, A_URI);
    scheduler.submit(snap('with preview', 1));
    timers.advance(60_000);

    // Dismiss resolves first, then deletes the preview's text.
    scheduler.releaseFromLabeling(W, A_URI);
    expect(detector.calls).toHaveLength(0);
    const removed = { ...snap('without preview', 2), observedAt: timers.now() };
    scheduler.submit(removed);
    timers.advance(3_000);

    expect(detector.calls.map((c) => c.input.content)).toEqual([
      removed.content,
    ]);
  });

  it('lets a request already running finish, and holds what comes after', async () => {
    const { scheduler, detector, delivered } = setup();
    scheduler.submit(snap('one', 1));
    scheduler.holdForLabeling(W, A_URI);
    scheduler.submit(snap('two', 2));

    detector.calls[0].resolve(ok([0]));
    await settle();

    expect(delivered).toHaveLength(1);
    expect(detector.calls).toHaveLength(1);
    expect(scheduler.fileState(W, A_URI)?.waitingFor).toBe('labeling');

    scheduler.releaseFromLabeling(W, A_URI);
    expect(detector.calls).toHaveLength(2);
  });

  it('is idempotent, and leaves other files alone', () => {
    const { scheduler, detector } = setup();
    scheduler.holdForLabeling(W, A_URI);
    scheduler.holdForLabeling(W, A_URI);
    scheduler.submit(snap('a', 1));
    scheduler.submit(snap('b', 1, `${W}/B.java`));
    expect(detector.calls.map((c) => c.input.fileUri)).toEqual([`${W}/B.java`]);

    scheduler.releaseFromLabeling(W, A_URI);
    scheduler.releaseFromLabeling(W, A_URI);
    expect(detector.calls).toHaveLength(2);
  });

  it('runs nothing on release when there is no pending work', () => {
    const { scheduler, detector } = setup();
    scheduler.holdForLabeling(W, A_URI);
    scheduler.releaseFromLabeling(W, A_URI);
    expect(detector.calls).toHaveLength(0);
  });
});
