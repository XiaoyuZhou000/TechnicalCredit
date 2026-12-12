import { performance } from 'perf_hooks';

import { ResultCache, sha256Hex } from '@/background/cache/resultCache';
import {
  DEFAULT_MAX_FAN_OUT,
  Scheduler,
  type Admission,
} from '@/background/scheduler/scheduler';
import { analysisFingerprint } from '@/context/dependencyContext/fingerprint';
import type { ContextSelection } from '@/context/dependencyContext/types';
import { CONTEXT_VERSION } from '@/context/dependencyContext/version';
import { createFakeTimers } from '@/test/background/fakeTimers';
import {
  B_URI,
  HASH,
  ScriptedDetector,
  W,
  harness,
  has,
  identity,
  ok,
  settle,
  snapshot,
  type Harness,
} from '@/test/background/fingerprintScheduler';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';

/**
 * Card 22 US4 (constitution XIII, clarifications Q1–Q3): one change to B schedules at most
 * `maxFanOut` importers, most recently reported first; the rest are logged and get a fresh look
 * at their next report. Every global limit still applies. Fake clock, scripted detector.
 */

const COUNT = 10;
const uriOf = (i: number) => `file:///w/app/F${i}.java`;
const textOf = (i: number) => `class F${i} { B b; }`;
const URIS = Array.from({ length: COUNT }, (_, i) => uriOf(i));

function selection(
  contentHash: string,
  pairs: readonly (readonly [string, string])[],
): ContextSelection {
  const base = {
    candidates: pairs.map(([uri, hash], i) => ({
      uri,
      contentHash: hash,
      workspaceId: W,
      firstImportLine: i + 2,
    })),
    omitted: {},
    indexIncomplete: false,
    scope: 'oneHopImports' as const,
  };
  return {
    ...base,
    fingerprint: analysisFingerprint(contentHash, base, CONTEXT_VERSION),
  };
}

interface World extends Harness {
  deps: (readonly [string, string])[];
  report(dependents?: readonly string[]): void;
  finishAll(): Promise<void>;
  open(i: number, at: number): void;
}

function world(
  options: {
    maxConcurrent?: number;
    maxFanOut?: number;
    admission?: Admission;
  } = {},
): World {
  const w = {} as World;
  w.deps = [[B_URI, HASH.B1]];
  const h = harness(
    (uri, contentHash) =>
      uri === B_URI ? undefined : selection(contentHash, w.deps),
    options,
  );
  Object.assign(w, h);
  w.open = (i, at) => {
    h.clock.advance(at - h.clock.now());
    h.scheduler.submit(
      snapshot(textOf(i), {
        fileUri: uriOf(i),
        trigger: 'open',
        observedAt: at,
      }),
    );
  };
  w.report = (dependents = URIS) => {
    h.scheduler.dependenciesChanged({
      changed: B_URI,
      observedAt: h.clock.now(),
      dependents,
    });
  };
  w.finishAll = async () => {
    for (const call of h.detector.calls) {
      const deps = call.input.dependencies;
      call.resolve(ok(deps === undefined ? undefined : identity(deps)));
    }
    await settle();
  };
  return w;
}

/** Ten files opened 100 ms apart, each analysed and stored against B1. */
async function tenSettled(
  options: Parameters<typeof world>[0] = {},
): Promise<World> {
  const w = world(options);
  for (let i = 0; i < COUNT; i++) {
    w.open(i, i * 100);
  }
  await w.finishAll();
  expect(w.detector.calls).toHaveLength(COUNT);
  w.clock.advance(10_000 - w.clock.now());
  return w;
}

function linesFor(lines: readonly string[], prefix: string): string[] {
  return URIS.filter((uri) =>
    lines.some((l) => l.includes(prefix) && l.endsWith(uri)),
  );
}

function startedAfter(w: World, from: number): string[] {
  return w.detector.calls.slice(from).map((c) => c.input.fileUri);
}

describe('one change can’t flood the queue (US4)', () => {
  it('triggers the 4 most recently reported, and counts the rest (US4.1)', async () => {
    const w = await tenSettled();
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    expect(
      has(
        w.lines,
        `dependency changed ${B_URI}: relevant=10 scheduled=4 capped=6`,
      ),
    ).toBe(true);
    const triggered = [uriOf(9), uriOf(8), uriOf(7), uriOf(6)];
    expect(startedAfter(w, COUNT)).toEqual(triggered);
    expect(linesFor(w.lines, 'pending (dependency changed)').sort()).toEqual(
      [...triggered].sort(),
    );
    expect(linesFor(w.lines, 'fan-out capped')).toEqual(URIS.slice(0, 6));
  });

  it('breaks ties in report time by URI', async () => {
    const w = world({ maxFanOut: 2 });
    // F3 and F1 reported last, at the same time; F2 earlier.
    w.open(2, 0);
    w.open(3, 500);
    w.open(1, 500);
    await w.finishAll();
    w.deps = [[B_URI, HASH.B2]];
    w.report([uriOf(1), uriOf(2), uriOf(3)]);
    expect(startedAfter(w, 3)).toEqual([uriOf(1), uriOf(3)]);
    expect(linesFor(w.lines, 'fan-out capped')).toEqual([uriOf(2)]);
  });

  it('leaves capped files idle until their next report, which is decided as a change (US4.2)', async () => {
    const w = await tenSettled();
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    const started = w.detector.calls.length;
    for (const uri of URIS.slice(0, 6)) {
      const state = w.scheduler.fileState(W, uri);
      expect(state?.pending).toBeUndefined();
      expect(state?.active).toBeUndefined();
    }
    expect(w.clock.pendingCount).toBe(0);
    w.clock.advance(60_000);
    expect(w.detector.calls).toHaveLength(started);

    // An activation of F0: the same text, but the mark makes it a change.
    w.scheduler.submit(
      snapshot(textOf(0), {
        fileUri: uriOf(0),
        trigger: 'activate',
        observedAt: w.clock.now(),
        version: 2,
      }),
    );
    expect(
      w.lines.some((l) => l.includes('fresh look') && l.endsWith(uriOf(0))),
    ).toBe(true);
    expect(startedAfter(w, started)).toEqual([uriOf(0)]);
    expect(
      w.detector.calls.at(-1)?.input.dependencies?.candidates[0]?.contentHash,
    ).toBe(HASH.B2);

    // The mark is gone: a second activation is a repeat.
    await w.finishAll();
    w.scheduler.submit(
      snapshot(textOf(0), {
        fileUri: uriOf(0),
        trigger: 'activate',
        observedAt: w.clock.now(),
        version: 3,
      }),
    );
    expect(startedAfter(w, started)).toEqual([uriOf(0)]);
  });

  it('clears the mark when a capped file is decided for another reason', async () => {
    const w = await tenSettled();
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    const started = w.detector.calls.length;
    w.scheduler.submit(
      snapshot(`${textOf(1)} // edited`, {
        fileUri: uriOf(1),
        observedAt: w.clock.now(),
        version: 2,
      }),
    );
    expect(startedAfter(w, started)).toEqual([uriOf(1)]);
    await w.finishAll();
    const freshLooks = w.lines.filter((l) => l.includes('fresh look')).length;
    w.scheduler.submit(
      snapshot(`${textOf(1)} // edited`, {
        fileUri: uriOf(1),
        trigger: 'activate',
        observedAt: w.clock.now(),
        version: 3,
      }),
    );
    expect(w.lines.filter((l) => l.includes('fresh look'))).toHaveLength(
      freshLooks,
    );
    expect(startedAfter(w, started)).toEqual([uriOf(1)]);
  });

  it('clears the mark on close; a reopen is a first report as before', async () => {
    const w = await tenSettled();
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    w.scheduler.closed({
      workspaceId: W,
      fileUri: uriOf(2),
      observedAt: w.clock.now(),
    });
    w.clock.advance(60_000);
    const started = w.detector.calls.length;
    w.open(2, w.clock.now());
    expect(w.lines.some((l) => l.includes('fresh look'))).toBe(false);
    // Decided against B2 at once: a reopen is a first report, mark or no mark.
    expect(startedAfter(w, started)).toEqual([uriOf(2)]);
  });

  it('never runs more than the concurrency limit; the rest wait for a slot (US4.3)', async () => {
    const w = world({ maxConcurrent: 2 });
    for (let i = 0; i < 4; i++) {
      w.open(i, i * 100);
      // One at a time, so all four are stored against B1 before B changes.
      await w.finishAll();
    }
    const started = w.detector.calls.length;
    w.deps = [[B_URI, HASH.B2]];
    w.report(URIS.slice(0, 4));
    expect(startedAfter(w, started)).toEqual([uriOf(3), uriOf(2)]);
    expect(w.lines.filter((l) => l.includes('waiting for slot'))).toHaveLength(
      2,
    );
    await w.finishAll();
    expect(startedAfter(w, started)).toHaveLength(4);
  });

  it('waits for live when admission refuses, while a cache hit is still delivered (US4.4)', async () => {
    let refusal: string | undefined;
    const listeners = new Set<() => void>();
    const admission: Admission = {
      refusal: () => refusal,
      onChange: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const w = world({ admission });
    w.open(0, 0);
    w.open(1, 100);
    await w.finishAll();
    // F1 visits B2 and back, so a result for F1 + B2 is stored and F1 is decided at B1 again.
    w.deps = [[B_URI, HASH.B2]];
    w.report([uriOf(1)]);
    await w.finishAll();
    w.deps = [[B_URI, HASH.B1]];
    w.report([uriOf(1)]);
    expect(w.deliveries.at(-1)?.source).toBe('cache');

    const started = w.detector.calls.length;
    const delivered = w.deliveries.length;
    refusal = 'paused';
    w.deps = [[B_URI, HASH.B2]];
    w.report([uriOf(0), uriOf(1)]);
    expect(startedAfter(w, started)).toEqual([]);
    expect(
      w.lines.some(
        (l) => l.includes('waiting for live (paused)') && l.endsWith(uriOf(0)),
      ),
    ).toBe(true);
    const latest = w.deliveries.slice(delivered);
    expect(latest.map((d) => [d.fileUri, d.source])).toEqual([
      [uriOf(1), 'cache'],
    ]);

    refusal = undefined;
    for (const listener of listeners) {
      listener();
    }
    expect(startedAfter(w, started)).toEqual([uriOf(0)]);
  });
});

describe('the fan-out bound (FR-015)', () => {
  function make(maxFanOut: number) {
    return new Scheduler({
      inner: { submit: () => {}, closed: () => {} },
      detector: new ScriptedDetector(),
      cache: new ResultCache({ store: createMemoryCacheStore(), now: () => 0 }),
      hash: sha256Hex,
      log: () => {},
      clock: createFakeTimers(),
      maxFanOut,
    });
  }

  it.each([0, 1.5, -1, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects %p',
    (value) => {
      expect(() => make(value)).toThrow(RangeError);
    },
  );

  it.each([1, DEFAULT_MAX_FAN_OUT])('accepts %p', (value) => {
    expect(() => make(value).dispose()).not.toThrow();
  });

  it('defaults to 4', () => {
    expect(DEFAULT_MAX_FAN_OUT).toBe(4);
  });
});

describe('deciding relevance stays cheap (SC-007)', () => {
  it('takes a median under 1 ms for 50 importers with 8-pair selections', async () => {
    const pairs = (hash: string) =>
      Array.from(
        { length: 8 },
        (_, i) =>
          [`file:///w/domain/D${i}.java`, i === 0 ? hash : HASH.C1] as const,
      );
    const deps = pairs(HASH.B1);
    const h = harness((uri, contentHash) =>
      uri.includes('/app/') ? selection(contentHash, deps) : undefined,
    );
    const many = Array.from(
      { length: 50 },
      (_, i) => `file:///w/app/M${i}.java`,
    );
    many.forEach((uri, i) =>
      h.scheduler.submit(
        snapshot(`class M${i} {}`, { fileUri: uri, observedAt: 0 }),
      ),
    );
    for (const call of h.detector.calls) {
      const d = call.input.dependencies;
      call.resolve(ok(d === undefined ? undefined : identity(d)));
    }
    await settle();
    const times: number[] = [];
    for (let run = 0; run < 20; run++) {
      // Unchanged: every importer is checked and none is relevant, so no timer or call blurs it.
      const t0 = performance.now();
      h.scheduler.dependenciesChanged({
        changed: 'file:///w/domain/D0.java',
        observedAt: 0,
        dependents: many,
      });
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    expect(times[10]).toBeLessThan(1);
  });
});
