import { ResultCache, sha256Hex } from '@/background/cache/resultCache';
import type { DetectorResult } from '@/background/detector/detector';
import { MockDetector } from '@/background/detector/mockDetector';
import {
  Scheduler,
  type Admission,
  type DependencyStats,
} from '@/background/scheduler/scheduler';
import type { ContextSelection } from '@/context/dependencyContext/types';
import { createFakeTimers } from '@/test/background/fakeTimers';
import {
  A_URI,
  B_URI,
  C_URI,
  HASH,
  W,
  harness,
  ok,
  selectionFor,
  settle,
  snapshot,
} from '@/test/background/fingerprintScheduler';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';

/**
 * Card 23 US4: dependency-triggered work is counted (clarification Q3) and a burst stays inside
 * the existing limits, with no new one (clarification Q2, FR-014). Scripted detector, fake clock.
 */

const TEXT = 'class A { B b; }';
const OTHER = 'class C { B b; }';
const ZERO: DependencyStats = {
  queued: 0,
  capped: 0,
  cacheHits: 0,
  calls: 0,
  held: 0,
  rechecked: 0,
};

const inputsChanged: DetectorResult = {
  ok: false,
  failure: { kind: 'skipped', reason: 'inputs-changed' },
};
const syntaxErrors: DetectorResult = {
  ok: false,
  failure: { kind: 'skipped', reason: 'syntax-errors' },
};

/** A on B; the test moves B's hash in the "index" and reports it, as card 22's index does. */
function oneFile(options: Parameters<typeof harness>[1] = {}) {
  const b1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
  const b2 = selectionFor(TEXT, [[B_URI, HASH.B2]]);
  let current = b1;
  const h = harness((uri) => (uri === A_URI ? current : undefined), options);
  const report = () =>
    h.scheduler.dependenciesChanged({
      changed: B_URI,
      observedAt: h.clock.now(),
      dependents: [A_URI],
    });
  return {
    h,
    b1,
    b2,
    select: (next: ContextSelection) => {
      current = next;
    },
    report,
    stats: () => h.scheduler.dependencyStats(),
  };
}

async function analysedOnce(s: ReturnType<typeof oneFile>) {
  s.h.scheduler.submit(snapshot(TEXT));
  s.h.detector.calls.at(-1)?.resolve(ok());
  await settle();
}

describe('each dependency counter on its own (US4.2)', () => {
  it('queued and calls: a triggered file analysed again', async () => {
    const s = oneFile();
    await analysedOnce(s);
    expect(s.stats()).toEqual(ZERO);
    s.select(s.b2);
    s.report();
    expect(s.stats()).toMatchObject({ queued: 1, calls: 0 });
    expect(s.h.detector.calls).toHaveLength(2);
    s.h.detector.calls[1]?.resolve(ok());
    await settle();
    expect(s.stats()).toEqual({ ...ZERO, queued: 1, calls: 1 });
  });

  it('cacheHits: a triggered file the cache answers', async () => {
    const s = oneFile();
    await analysedOnce(s);
    s.select(s.b2);
    s.report();
    s.h.detector.calls[1]?.resolve(ok());
    await settle();
    s.select(s.b1);
    s.report();
    expect(s.h.detector.calls).toHaveLength(2);
    expect(s.stats()).toEqual({ ...ZERO, queued: 2, calls: 1, cacheHits: 1 });
  });

  it('capped and a fresh look: past the bound, then queued at the next report', async () => {
    const a1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const a2 = selectionFor(TEXT, [[B_URI, HASH.B2]]);
    const c1 = selectionFor(OTHER, [[B_URI, HASH.B1]]);
    const c2 = selectionFor(OTHER, [[B_URI, HASH.B2]]);
    let moved = false;
    const h = harness(
      (uri) =>
        uri === A_URI
          ? moved
            ? a2
            : a1
          : uri === C_URI
            ? moved
              ? c2
              : c1
            : undefined,
      { maxFanOut: 1 },
    );
    h.scheduler.submit(snapshot(TEXT, { observedAt: 1 }));
    h.scheduler.submit(snapshot(OTHER, { fileUri: C_URI, observedAt: 0 }));
    h.detector.calls.forEach((call) => call.resolve(ok()));
    await settle();
    moved = true;
    h.scheduler.dependenciesChanged({
      changed: B_URI,
      observedAt: 2,
      dependents: [A_URI, C_URI],
    });
    expect(h.scheduler.dependencyStats()).toMatchObject({
      queued: 1,
      capped: 1,
    });
    h.scheduler.submit(
      snapshot(OTHER, { fileUri: C_URI, trigger: 'activate', observedAt: 3 }),
    );
    expect(h.scheduler.dependencyStats()).toMatchObject({
      queued: 2,
      capped: 1,
    });
  });

  it('held: triggered work waiting for a slot', async () => {
    const s = oneFile({ maxConcurrent: 1 });
    await analysedOnce(s);
    // Another file holds the only slot.
    s.h.scheduler.submit(snapshot(OTHER, { fileUri: C_URI }));
    s.select(s.b2);
    s.report();
    expect(s.stats()).toMatchObject({ queued: 1, held: 1, calls: 0 });
  });

  it('held: triggered work waiting for the index', async () => {
    let waiting = false;
    const s = oneFile({
      indexWait: { waiting: () => waiting, onChange: () => () => {} },
    });
    await analysedOnce(s);
    waiting = true;
    s.select(s.b2);
    s.report();
    expect(s.stats()).toMatchObject({ queued: 1, held: 1 });
  });

  it('rechecked: triggered work whose inputs moved first, queued again', async () => {
    const s = oneFile();
    await analysedOnce(s);
    s.select(s.b2);
    s.report();
    // The selection moves once more before the run's first request.
    const b3 = selectionFor(TEXT, [[B_URI, '3'.repeat(64)]]);
    s.select(b3);
    s.h.detector.calls[1]?.resolve(inputsChanged);
    await settle();
    expect(s.stats()).toMatchObject({ queued: 2, rechecked: 1, calls: 0 });
    expect(s.h.detector.calls).toHaveLength(3);
    expect(s.h.detector.calls[2]?.input.dependencies).toBe(b3);
    s.h.detector.calls[2]?.resolve(ok());
    await settle();
    const stats = s.stats();
    expect(stats).toEqual({ ...ZERO, queued: 2, rechecked: 1, calls: 1 });
    expect(stats.queued).toBe(stats.cacheHits + stats.calls + stats.rechecked);
  });

  it('an edit to A moves none of them', async () => {
    const s = oneFile();
    await analysedOnce(s);
    s.h.scheduler.submit(snapshot('class A { B b; int n; }', { version: 2 }));
    s.h.detector.calls.at(-1)?.resolve(ok());
    await settle();
    expect(s.stats()).toEqual(ZERO);
  });

  it('a triggered run skipped for another reason counts only in skipped', async () => {
    const s = oneFile();
    await analysedOnce(s);
    s.select(s.b2);
    s.report();
    s.h.detector.calls[1]?.resolve(syntaxErrors);
    await settle();
    expect(s.stats()).toEqual({ ...ZERO, queued: 1 });
    expect(s.h.scheduler.stats().skipped).toBe(1);
  });

  it('returns a frozen snapshot', () => {
    const s = oneFile();
    const stats = s.stats();
    expect(Object.isFrozen(stats)).toBe(true);
    expect(s.stats()).not.toBe(stats);
  });
});

const IMPORTERS = 20;
const DEPENDENCIES = 5;
const QUIET = 3000;
const COOLDOWN = 10_000;

describe('a burst across many importers stays inside the limits (US4.1)', () => {
  it('20 importers of 5 files: 4 per change, 2 at a time, one call each, every item counted', async () => {
    const uri = (i: number) => `file:///w/app/F${i}.java`;
    const dep = (k: number) => `file:///w/domain/B${k}.java`;
    const text = (i: number) => `class F${i} { B${i % DEPENDENCIES} b; }`;
    let moved = false;
    const selections = new Map<
      string,
      readonly [ContextSelection, ContextSelection]
    >();
    for (let i = 0; i < IMPORTERS; i++) {
      const k = i % DEPENDENCIES;
      selections.set(uri(i), [
        selectionFor(text(i), [[dep(k), HASH.B1]]),
        selectionFor(text(i), [[dep(k), HASH.B2]]),
      ]);
    }
    const h = harness((fileUri) => selections.get(fileUri)?.[moved ? 1 : 0], {
      quietMs: QUIET,
      cooldownMs: COOLDOWN,
      maxConcurrent: 2,
    });
    let maxRunning = 0;
    const drainCalls = async (from: number) => {
      let next = from;
      for (
        let guard = 0;
        guard < 200 && next < h.detector.calls.length;
        guard++
      ) {
        maxRunning = Math.max(maxRunning, h.scheduler.running());
        h.detector.calls[next]?.resolve(ok());
        next++;
        await settle();
      }
      return next;
    };
    for (let i = 0; i < IMPORTERS; i++) {
      h.scheduler.submit(snapshot(text(i), { fileUri: uri(i) }));
    }
    h.clock.advance(QUIET);
    const initial = await drainCalls(0);
    expect(initial).toBe(IMPORTERS);

    // Every dependency changes at once; the index reports each change's 4 importers.
    h.clock.advance(COOLDOWN);
    moved = true;
    for (let k = 0; k < DEPENDENCIES; k++) {
      const dependents = [...Array(IMPORTERS).keys()]
        .filter((i) => i % DEPENDENCIES === k)
        .map(uri)
        .sort();
      h.scheduler.dependenciesChanged({
        changed: dep(k),
        observedAt: h.clock.now(),
        dependents,
      });
    }
    expect(
      h.lines.filter((l) => l.includes('relevant=4 scheduled=4 capped=0')),
    ).toHaveLength(DEPENDENCIES);
    expect(h.detector.calls).toHaveLength(IMPORTERS);
    h.clock.advance(QUIET);
    const total = await drainCalls(IMPORTERS);

    expect(total - IMPORTERS).toBe(IMPORTERS);
    expect(maxRunning).toBeLessThanOrEqual(2);
    expect(h.scheduler.running()).toBe(0);
    expect(h.scheduler.pendingCount()).toBe(0);
    const stats = h.scheduler.dependencyStats();
    expect(stats).toEqual({
      queued: IMPORTERS,
      capped: 0,
      cacheHits: 0,
      calls: IMPORTERS,
      held: IMPORTERS - 2,
      rechecked: 0,
    });
    expect(stats.queued).toBe(stats.cacheHits + stats.calls + stats.rechecked);
    // Each importer ran once more, with its new selection.
    for (let i = 0; i < IMPORTERS; i++) {
      const runs = h.detector.calls.filter((c) => c.input.fileUri === uri(i));
      expect(runs.map((c) => c.input.dependencies)).toEqual(
        selections.get(uri(i)),
      );
    }
  });
});

describe('refused admission and the mock detector (US4.3, US4.5)', () => {
  it('keeps triggered work pending while admission refuses, delivering nothing older', async () => {
    let refused = false;
    let listener: (() => void) | undefined;
    const admission: Admission = {
      refusal: () => (refused ? 'closed' : undefined),
      onChange: (l) => {
        listener = l;
        return () => {
          listener = undefined;
        };
      },
    };
    const s = oneFile({ admission });
    await analysedOnce(s);
    const delivered = s.h.deliveries.length;
    refused = true;
    s.select(s.b2);
    s.report();
    expect(s.stats()).toMatchObject({ queued: 1, held: 1, calls: 0 });
    expect(s.h.scheduler.fileState(W, A_URI)?.waitingFor).toBe('live');
    expect(s.h.deliveries).toHaveLength(delivered);
    refused = false;
    listener?.();
    expect(s.h.detector.calls).toHaveLength(2);
    s.h.detector.calls[1]?.resolve(ok());
    await settle();
    expect(s.h.deliveries.at(-1)?.fingerprint).toBe(s.b2.fingerprint);
    expect(s.stats()).toEqual({ ...ZERO, queued: 1, held: 1, calls: 1 });
  });

  it('counts the mock detector’s runs as calls', async () => {
    const clock = createFakeTimers();
    const b1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const b2 = selectionFor(TEXT, [[B_URI, HASH.B2]]);
    let current = b1;
    const scheduler = new Scheduler({
      inner: { submit: () => {}, closed: () => {} },
      detector: new MockDetector({ timers: clock, delayMs: 0 }),
      cache: new ResultCache({ store: createMemoryCacheStore(), now: () => 0 }),
      hash: sha256Hex,
      log: () => {},
      clock,
      quietMs: 0,
      cooldownMs: 0,
      selectContext: () => current,
    });
    scheduler.submit(snapshot(TEXT));
    clock.advance(0);
    await settle();
    current = b2;
    scheduler.dependenciesChanged({
      changed: B_URI,
      observedAt: 0,
      dependents: [A_URI],
    });
    clock.advance(0);
    await settle();
    expect(scheduler.dependencyStats()).toMatchObject({ queued: 1, calls: 1 });
    scheduler.dispose();
  });
});
