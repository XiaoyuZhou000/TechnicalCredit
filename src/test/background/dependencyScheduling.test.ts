import { sha256Hex } from '@/background/cache/resultCache';
import type { DependencyChange } from '@/background/imports/types';
import { analysisFingerprint } from '@/context/dependencyContext/fingerprint';
import type { ContextSelection } from '@/context/dependencyContext/types';
import { CONTEXT_VERSION } from '@/context/dependencyContext/version';
import {
  A_URI,
  B_URI,
  C_URI,
  HASH,
  W,
  harness,
  has,
  identity,
  ok,
  settle,
  snapshot,
  type Harness,
} from '@/test/background/fingerprintScheduler';

/**
 * Card 22 US1, US2, US3 and US5: a change to a file B that open files import schedules each of
 * them under its own state and timing (constitution II, XIII). The selection is test-controlled,
 * standing in for the index's metadata, and every time is the fake clock's.
 */

const QUIET = 3000;
const COOL = 10_000;
const A_TEXT = 'class A { Order order; }';
const A2_URI = 'file:///w/app/A2.java';
const A2_TEXT = 'class A2 { Order order; }';

/** A selection of `pairs` for content with hash `contentHash`, fingerprinted for real. */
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
  /** What A (and A2) import now: `[uri, hash]` pairs, as the index would report them. */
  deps: (readonly [string, string])[];
  at(time: number): void;
  open(uri: string, text: string, time?: number): void;
  report(dependents?: readonly string[], changed?: string): void;
  /** Resolves call `n` (0-based) with a success that read what it was selected with. */
  finish(n: number): Promise<void>;
  starts(): number;
}

function world(options: { quietMs?: number; cooldownMs?: number } = {}): World {
  const w = {} as World;
  w.deps = [[B_URI, HASH.B1]];
  const h = harness(
    (uri, contentHash) =>
      uri === A_URI || uri === A2_URI
        ? selection(contentHash, w.deps)
        : undefined,
    {
      quietMs: options.quietMs ?? QUIET,
      cooldownMs: options.cooldownMs ?? COOL,
    },
  );
  Object.assign(w, h);
  w.at = (time) => h.clock.advance(time - h.clock.now());
  w.open = (uri, text, time = h.clock.now()) =>
    h.scheduler.submit(
      snapshot(text, { fileUri: uri, trigger: 'open', observedAt: time }),
    );
  w.report = (dependents = [A_URI], changed = B_URI) => {
    const change: DependencyChange = {
      changed,
      observedAt: h.clock.now(),
      dependents,
    };
    h.scheduler.dependenciesChanged(change);
  };
  w.finish = async (n) => {
    const call = h.detector.calls[n];
    const deps = call?.input.dependencies;
    call?.resolve(ok(deps === undefined ? undefined : identity(deps)));
    await settle();
  };
  w.starts = () => h.detector.calls.length;
  return w;
}

/** A open at 0, decided at 3 s, settled at 3 s: stored under A + B1. */
async function settledA(w: World): Promise<void> {
  w.open(A_URI, A_TEXT, 0);
  w.at(QUIET);
  expect(w.starts()).toBe(1);
  await w.finish(0);
  expect(has(w.lines, 'cache stored')).toBe(true);
}

function depsOf(w: World, n: number) {
  return w.detector.calls[n]?.input.dependencies?.candidates.map((c) => [
    c.uri,
    c.contentHash,
  ]);
}

describe('editing a dependency refreshes the files that use it (US1)', () => {
  it('analyses an idle A once, against B’s new hash (US1.1)', async () => {
    const w = world();
    await settledA(w);
    w.at(20_000);
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    expect(
      has(
        w.lines,
        `dependency changed ${B_URI}: relevant=1 scheduled=1 capped=0`,
      ),
    ).toBe(true);
    expect(has(w.lines, 'pending (dependency changed)')).toBe(true);
    w.at(20_000 + QUIET - 1);
    expect(w.starts()).toBe(1);
    w.at(20_000 + QUIET);
    expect(w.starts()).toBe(2);
    expect(depsOf(w, 1)).toEqual([[B_URI, HASH.B2]]);
  });

  it('waits out A’s cooldown when B changes 2 s after A settled (US1.2)', async () => {
    const w = world();
    await settledA(w); // settled at 3 s
    w.at(5000);
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    w.at(12_999);
    expect(w.starts()).toBe(1);
    w.at(13_000);
    expect(w.starts()).toBe(2);
  });

  it('waits out A’s quiet period when that ends later (US1.2)', async () => {
    const w = world();
    await settledA(w);
    w.at(11_000);
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    w.at(13_999);
    expect(w.starts()).toBe(1);
    w.at(14_000);
    expect(w.starts()).toBe(2);
  });

  it('hits the cache when B changes back before A is decided (US1.3)', async () => {
    const w = world();
    await settledA(w);
    w.at(20_000);
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    w.at(21_000);
    w.deps = [[B_URI, HASH.B1]];
    w.report();
    w.at(30_000);
    expect(w.starts()).toBe(1);
    expect(has(w.lines, 'cache hit')).toBe(true);
    expect(w.deliveries.at(-1)?.source).toBe('cache');
  });

  it('decides A with the smaller selection when an import stops resolving (US1.4)', async () => {
    const w = world();
    w.deps = [
      [B_URI, HASH.B1],
      [C_URI, HASH.C1],
    ];
    await settledA(w);
    w.at(20_000);
    w.deps = [[C_URI, HASH.C1]];
    w.report([A_URI], B_URI);
    w.at(30_000);
    expect(w.starts()).toBe(2);
    expect(depsOf(w, 1)).toEqual([[C_URI, HASH.C1]]);
  });
});

describe('many quick changes, one analysis (US2)', () => {
  it('collapses five changes to one pending item and one call (US2.1)', async () => {
    const w = world();
    await settledA(w);
    let t = 20_000;
    for (let i = 0; i < 5; i++) {
      w.at(t);
      w.deps = [[B_URI, sha256Hex(`b${i}`)]];
      w.report();
      t += 500;
    }
    w.at(t);
    w.deps = [
      [B_URI, sha256Hex('b4')],
      [C_URI, HASH.C1],
    ];
    w.report([A_URI], C_URI);
    const last = t;
    w.at(last + QUIET - 1);
    expect(w.starts()).toBe(1);
    w.at(last + QUIET);
    expect(w.starts()).toBe(2);
    expect(depsOf(w, 1)).toEqual([
      [B_URI, sha256Hex('b4')],
      [C_URI, HASH.C1],
    ]);
    expect(
      w.lines.filter((l) => l.includes('pending (dependency changed)')),
    ).toHaveLength(1);
    w.at(100_000);
    expect(w.starts()).toBe(2);
  });

  it('never cancels or doubles a running call, and keeps the trigger through a repeat (US2.2, FR-008)', async () => {
    const w = world();
    w.open(A_URI, A_TEXT, 0);
    w.at(QUIET);
    expect(w.starts()).toBe(1);
    w.at(4000);
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    expect(has(w.lines, 'pending (dependency changed)')).toBe(true);
    // A tab switch back to A: the same text, but the running call read the older B.
    w.scheduler.submit(
      snapshot(A_TEXT, { trigger: 'activate', observedAt: 4500, version: 2 }),
    );
    expect(has(w.lines, 'pending cleared')).toBe(false);
    w.at(60_000);
    expect(w.starts()).toBe(1);
    expect(has(w.lines, 'cancelled')).toBe(false);
    await w.finish(0); // settles at 60 s
    w.at(60_000 + COOL - 1);
    expect(w.starts()).toBe(1);
    w.at(60_000 + COOL);
    expect(w.starts()).toBe(2);
    expect(depsOf(w, 1)).toEqual([[B_URI, HASH.B2]]);
  });

  it('decides again after the running call settles, and starts nothing on a hit (US2.3)', async () => {
    const w = world();
    await settledA(w); // A + B1 stored
    w.at(20_000);
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    w.at(23_000);
    expect(w.starts()).toBe(2); // A + B2 running
    w.deps = [[B_URI, HASH.B1]];
    w.report();
    await w.finish(1);
    w.at(60_000);
    expect(w.starts()).toBe(2);
    expect(has(w.lines, 'cache hit')).toBe(true);
  });

  it('makes the stale-result retry and a pending trigger one item (US2.4)', async () => {
    const w = world();
    w.open(A_URI, A_TEXT, 0);
    w.at(QUIET);
    const selected = w.detector.calls[0]?.input.dependencies;
    expect(selected).toBeDefined();
    w.at(4000);
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    // The run read B's new text: card 21's stale path.
    if (selected !== undefined) {
      w.detector.calls[0]?.resolve(ok(identity(selected, [HASH.B2])));
    }
    await settle();
    expect(has(w.lines, 'result stale (dependency changed)')).toBe(true);
    w.at(60_000);
    // The A + B2 result was stored under what was read, so the one re-decision hits.
    expect(w.starts()).toBe(1);
    expect(has(w.lines, 'cache hit')).toBe(true);
    w.at(200_000);
    expect(w.starts()).toBe(1);
  });

  it('analyses an edit and a dependency change together, once (US2.5)', async () => {
    const w = world();
    await settledA(w);
    w.at(20_000);
    const edited = 'class A { Order order; int n; }';
    w.scheduler.submit(snapshot(edited, { version: 2, observedAt: 20_000 }));
    w.at(20_500);
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    w.at(20_500 + QUIET);
    expect(w.starts()).toBe(2);
    expect(w.detector.calls[1]?.input.content).toBe(edited);
    expect(depsOf(w, 1)).toEqual([[B_URI, HASH.B2]]);
    w.at(100_000);
    expect(w.starts()).toBe(2);
  });
});

describe('only relevant changes schedule work (US3)', () => {
  it('ignores a closed A, and decides it against the current B when reopened (US3.4)', async () => {
    const w = world();
    await settledA(w);
    w.scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 4000 });
    w.at(20_000);
    const gets = w.store.gets;
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    expect(has(w.lines, 'dependency changed')).toBe(false);
    expect(w.clock.pendingCount).toBe(0);
    expect(w.store.gets).toBe(gets);
    w.at(40_000);
    expect(w.starts()).toBe(1);
    w.open(A_URI, A_TEXT);
    w.at(40_000 + QUIET);
    expect(w.starts()).toBe(2);
    expect(depsOf(w, 1)).toEqual([[B_URI, HASH.B2]]);
  });

  it('ignores a file that was never opened', () => {
    const w = world();
    w.report([A_URI]);
    expect(w.scheduler.fileState(W, A_URI)).toBeUndefined();
    expect(w.lines).toEqual([]);
  });

  it('does nothing when A’s fingerprint is unchanged (US3.5)', async () => {
    const w = world();
    await settledA(w);
    w.at(20_000);
    const gets = w.store.gets;
    w.report();
    expect(has(w.lines, 'dependency changed')).toBe(false);
    expect(w.store.gets).toBe(gets);
    expect(w.clock.pendingCount).toBe(0);
    w.at(60_000);
    expect(w.starts()).toBe(1);
  });

  it('ignores a URI it doesn’t know', async () => {
    const w = world();
    await settledA(w);
    w.deps = [[B_URI, HASH.B2]];
    w.report(['file:///w/other/Unknown.java']);
    expect(has(w.lines, 'dependency changed')).toBe(false);
    expect(w.clock.pendingCount).toBe(0);
  });

  it('does nothing after disposal', async () => {
    const w = world();
    await settledA(w);
    w.scheduler.dispose();
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    expect(has(w.lines, 'dependency changed')).toBe(false);
    expect(w.clock.pendingCount).toBe(0);
  });
});

describe('each file keeps its own timing (US5)', () => {
  /** A settled at `aAt` and A2 settled at `a2At`, both decided right away. */
  async function two(aAt: number, a2At: number): Promise<World> {
    const w = world({ quietMs: QUIET });
    const order = [
      [A_URI, A_TEXT, aAt],
      [A2_URI, A2_TEXT, a2At],
    ] as const;
    const sorted = [...order].sort((x, y) => x[2] - y[2]);
    for (const [uri, text, time] of sorted) {
      w.at(time - QUIET);
      w.open(uri, text);
      w.at(time);
      await w.finish(w.starts() - 1);
    }
    return w;
  }

  function startOf(w: World, uri: string, from: number): number | undefined {
    return w.detector.calls.findIndex(
      (c, i) => i >= from && c.input.fileUri === uri,
    );
  }

  it.each([
    ['A in cooldown, A2 idle', 20_000, 5000, 30_000, 24_000],
    ['A idle, A2 in cooldown', 5000, 20_000, 24_000, 30_000],
  ])(
    '%s: each starts at its own deadline (US5.1)',
    async (_name, aAt, a2At, aStart, a2Start) => {
      const w = await two(aAt, a2At);
      const before = w.starts();
      w.at(21_000);
      w.deps = [[B_URI, HASH.B2]];
      w.report([A_URI, A2_URI]);
      expect(w.clock.pendingCount).toBe(2);
      const first = Math.min(aStart, a2Start);
      const second = Math.max(aStart, a2Start);
      const firstUri = aStart < a2Start ? A_URI : A2_URI;
      const secondUri = aStart < a2Start ? A2_URI : A_URI;
      w.at(first - 1);
      expect(w.starts()).toBe(before);
      w.at(first);
      expect(w.starts()).toBe(before + 1);
      expect(w.detector.calls[before]?.input.fileUri).toBe(firstUri);
      w.at(second - 1);
      expect(w.starts()).toBe(before + 1);
      w.at(second);
      expect(w.starts()).toBe(before + 2);
      expect(startOf(w, secondUri, before + 1)).toBe(before + 1);
    },
  );

  it('keeps B’s own analysis on B’s timing (US5.2)', async () => {
    const w = world();
    await settledA(w); // A settled at 3 s
    w.at(5000);
    w.scheduler.submit(
      snapshot('class B {}', {
        fileUri: B_URI,
        trigger: 'edit',
        observedAt: 5000,
      }),
    );
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    w.at(7999);
    expect(w.starts()).toBe(1);
    w.at(8000);
    expect(w.detector.calls.map((c) => c.input.fileUri)).toEqual([
      A_URI,
      B_URI,
    ]);
    w.at(12_999);
    expect(w.starts()).toBe(2);
    w.at(13_000);
    expect(w.detector.calls[2]?.input.fileUri).toBe(A_URI);
  });

  it('holds one timer per file, only while work is pending (US5.3)', async () => {
    const w = world();
    await settledA(w);
    expect(w.clock.pendingCount).toBe(0);
    w.at(20_000);
    for (const hash of [HASH.B2, HASH.C1, HASH.B1, HASH.B2]) {
      w.deps = [[B_URI, hash]];
      w.report();
      expect(w.clock.pendingCount).toBe(1);
      w.at(w.clock.now() + 100);
    }
    w.at(30_000);
    expect(w.starts()).toBe(2); // dispatched
    expect(w.clock.pendingCount).toBe(0);
    await w.finish(1);
    // A cache hit clears it.
    w.at(50_000);
    w.deps = [[B_URI, HASH.B1]];
    w.report();
    expect(w.clock.pendingCount).toBe(1);
    w.at(60_000);
    expect(has(w.lines, 'cache hit')).toBe(true);
    expect(w.clock.pendingCount).toBe(0);
    // Close clears it.
    w.deps = [[B_URI, HASH.C1]];
    w.report();
    expect(w.clock.pendingCount).toBe(1);
    w.scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 60_000 });
    expect(w.clock.pendingCount).toBe(0);
    // Disposal clears it.
    w.open(A_URI, A_TEXT, 70_000);
    w.at(70_000 + QUIET);
    w.deps = [[B_URI, HASH.B2]];
    w.report();
    w.scheduler.dispose();
    expect(w.clock.pendingCount).toBe(0);
  });
});
