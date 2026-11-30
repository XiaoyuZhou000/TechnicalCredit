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
