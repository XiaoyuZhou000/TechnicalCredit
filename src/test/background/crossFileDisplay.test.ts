import { sha256Hex } from '@/background/cache/resultCache';
import type { DeliveredResult } from '@/background/scheduler/scheduler';
import {
  SuggestionStore,
  type SuggestionQuery,
} from '@/background/suggestions/suggestionStore';
import { DEFAULT_CONTEXT_LIMITS } from '@/context/dependencyContext/limits';
import { selectDependencies } from '@/context/dependencyContext/select';
import type {
  AnalysisScope,
  ContextSelection,
} from '@/context/dependencyContext/types';
import { fileUri } from '@/test/background/memoryWorkspace';
import { oneHopWorkspace } from '@/test/context/oneHopWorkspace';
import { initParser } from '@/test/context/parserSetup';
import {
  A_URI,
  B_URI,
  HASH,
  harness,
  identity,
  ok,
  selectionFor,
  settle,
  snapshot,
} from '@/test/background/fingerprintScheduler';

/**
 * Card 23: a result computed with one-hop context is shown only while A and every dependency it
 * summarised are unchanged (constitution XIV). Store, scheduler and timing, offline.
 */

const TEXT = 'class A { Order order; }';

describe('delivered fingerprint (FR-007)', () => {
  it('a cache hit with a selection carries the selection’s fingerprint', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const first = harness((uri) => (uri === A_URI ? S : undefined));
    first.scheduler.submit(snapshot(TEXT));
    first.detector.calls[0]?.resolve(ok());
    await settle();

    const second = harness((uri) => (uri === A_URI ? S : undefined), {
      store: first.store,
    });
    second.scheduler.submit(snapshot(TEXT));
    expect(second.detector.calls).toHaveLength(0);
    expect(second.deliveries).toHaveLength(1);
    expect(second.deliveries[0]).toMatchObject({
      source: 'cache',
      withContext: true,
      fingerprint: S.fingerprint,
    });
  });

  it('a settled one-hop success carries the key it was stored under', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = harness((uri) => (uri === A_URI ? S : undefined));
    h.scheduler.submit(snapshot(TEXT));
    h.detector.calls[0]?.resolve(ok(identity(S)));
    await settle();
    expect(h.deliveries[0]).toMatchObject({
      source: 'detector',
      withContext: true,
      fingerprint: S.fingerprint,
    });
  });

  it('a result with an unreadable dependency carries the decision’s fingerprint', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = harness((uri) => (uri === A_URI ? S : undefined));
    h.scheduler.submit(snapshot(TEXT));
    h.detector.calls[0]?.resolve(ok(identity(S, [null])));
    await settle();
    expect(h.deliveries[0]).toMatchObject({
      withContext: true,
      fingerprint: S.fingerprint,
      unreadableDependencies: 1,
    });
  });

  it('a single-file delivery has no fingerprint, fresh or cached', async () => {
    const first = harness(() => undefined);
    first.scheduler.submit(snapshot(TEXT));
    first.detector.calls[0]?.resolve(ok());
    await settle();
    const second = harness(() => undefined, { store: first.store });
    second.scheduler.submit(snapshot(TEXT));
    const deliveries = [...first.deliveries, ...second.deliveries];
    expect(deliveries.map((d) => d.source)).toEqual(['detector', 'cache']);
    for (const delivery of deliveries) {
      expect(delivery.contentHash).toBe(sha256Hex(TEXT));
      expect(delivery.withContext).toBeUndefined();
      expect(delivery.fingerprint).toBeUndefined();
    }
  });
});

const URI = A_URI;
const A_HASH = sha256Hex(TEXT);
const VERSION = 'scripted:1';
const FP1 = '1f'.repeat(32);
const FP2 = '2f'.repeat(32);

function contextDelivery(
  overrides: Partial<DeliveredResult> = {},
): DeliveredResult {
  const result = ok();
  return {
    workspaceId: 'file:///w',
    fileUri: URI,
    contentHash: A_HASH,
    content: TEXT,
    detectorId: 'scripted',
    detectorVersion: VERSION,
    findings: result.ok ? result.output.findings : [],
    source: 'detector',
    withContext: true,
    fingerprint: FP1,
    mode: 'multi-file',
    ...overrides,
  };
}

function query(overrides: Partial<SuggestionQuery> = {}): SuggestionQuery {
  return {
    fileUri: URI,
    contentHash: A_HASH,
    detectorVersion: VERSION,
    lineCount: 10,
    ...overrides,
  };
}

/** A store under one-hop scope whose current fingerprint the test sets. */
function oneHopStore(initial = FP1) {
  let fingerprint = initial;
  let scope: AnalysisScope = 'oneHopImports';
  const asked: [string, string][] = [];
  const store = new SuggestionStore({
    scope: () => scope,
    currentFingerprint: (fileUri, contentHash) => {
      asked.push([fileUri, contentHash]);
      return fingerprint;
    },
  });
  let changes = 0;
  store.onChange(() => changes++);
  return {
    store,
    asked,
    changes: () => changes,
    setFingerprint: (next: string) => {
      fingerprint = next;
    },
    setScope: (next: AnalysisScope) => {
      scope = next;
    },
  };
}

describe('old findings leave A when an import changes (US1)', () => {
  it('hides a context result once A’s fingerprint moves, preview included (US1.1)', async () => {
    const s = oneHopStore();
    await s.store.deliver(contextDelivery());
    expect(s.store.suggestionsFor(query())).toHaveLength(1);
    s.setFingerprint(FP2);
    expect(s.store.suggestionsFor(query())).toEqual([]);
    expect(s.store.forPreview({ ...query(), line: 0 })).toBeUndefined();
    expect(s.asked.at(-1)).toEqual([URI, A_HASH]);
  });

  it('shows a new delivery for the new fingerprint (US1.2)', async () => {
    const s = oneHopStore();
    await s.store.deliver(contextDelivery());
    s.setFingerprint(FP2);
    await s.store.deliver(contextDelivery({ fingerprint: FP2 }));
    expect(s.store.suggestionsFor(query())).toHaveLength(1);
  });

  it('shows the old result again when B returns, with no delivery (US1.3)', async () => {
    const s = oneHopStore();
    await s.store.deliver(contextDelivery());
    s.setFingerprint(FP2);
    expect(s.store.suggestionsFor(query())).toEqual([]);
    s.setFingerprint(FP1);
    expect(s.store.suggestionsFor(query())).toHaveLength(1);
  });

  it('keeps showing a result whose fingerprint hasn’t moved (US1.5)', async () => {
    const s = oneHopStore();
    await s.store.deliver(contextDelivery());
    for (let i = 0; i < 3; i++) {
      expect(s.store.suggestionsFor(query())).toHaveLength(1);
    }
  });

  it('hides a context result that arrived without a fingerprint', async () => {
    const s = oneHopStore();
    const { fingerprint: _omitted, ...bare } = contextDelivery();
    await s.store.deliver(bare);
    expect(s.store.suggestionsFor(query())).toEqual([]);
  });

  it('leaves a single-file result to its A-only check (clarification Q5)', async () => {
    const s = oneHopStore(FP2);
    const { fingerprint: _f, withContext: _w, ...single } = contextDelivery();
    await s.store.deliver(single);
    expect(s.store.suggestionsFor(query())).toHaveLength(1);
    expect(s.asked).toEqual([]);
  });

  it('without the option, a context result is shown exactly as before', async () => {
    const store = new SuggestionStore({ scope: () => 'oneHopImports' });
    await store.deliver(contextDelivery({ fingerprint: FP2 }));
    expect(store.suggestionsFor(query())).toHaveLength(1);
  });

  it('tells listeners when a named file holds a context result, and changes nothing (US1.1)', async () => {
    const s = oneHopStore();
    await s.store.deliver(contextDelivery());
    const before = s.changes();
    s.store.dependenciesChanged(['file:///w/other/Other.java']);
    expect(s.changes()).toBe(before);
    s.store.dependenciesChanged([URI]);
    expect(s.changes()).toBe(before + 1);
    expect(s.store.suggestionsFor(query())).toHaveLength(1);
  });

  it('stays silent for a named file holding only a single-file result', async () => {
    const s = oneHopStore();
    const { fingerprint: _f, withContext: _w, ...single } = contextDelivery();
    await s.store.deliver(single);
    const before = s.changes();
    s.store.dependenciesChanged([URI]);
    expect(s.changes()).toBe(before);
  });

  it('refresh() tells listeners, as a scope change needs (US5.4)', async () => {
    const s = oneHopStore();
    await s.store.deliver(contextDelivery());
    const before = s.changes();
    s.setScope('currentFile');
    s.store.refresh();
    expect(s.changes()).toBe(before + 1);
    expect(s.store.suggestionsFor(query())).toEqual([]);
  });
});

/** The harness's scheduler delivering into a real store, both reading the same selection. */
function wired(initial: ContextSelection | undefined) {
  let current: ContextSelection | undefined = initial;
  let scope: AnalysisScope = 'oneHopImports';
  const store = new SuggestionStore({
    scope: () => scope,
    currentFingerprint: (_uri, contentHash) =>
      current?.fingerprint ?? contentHash,
  });
  const h = harness((uri) => (uri === A_URI ? current : undefined), {
    onDelivery: (delivery) => void store.deliver(delivery),
  });
  const shown = () =>
    store.suggestionsFor(query({ detectorVersion: h.detector.version }));
  return {
    h,
    store,
    shown,
    select: (next: ContextSelection | undefined) => {
      current = next;
    },
    setScope: (next: AnalysisScope) => {
      scope = next;
    },
  };
}

const B1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
const B2 = selectionFor(TEXT, [[B_URI, HASH.B2]]);

describe('a result computed against an older B is never shown (US2)', () => {
  it('B changes while A’s call runs: delivered, not shown, and A+B2 decided next (US2.1)', async () => {
    const w = wired(B1);
    w.h.scheduler.submit(snapshot(TEXT));
    expect(w.h.detector.calls[0]?.input.dependencies).toBe(B1);
    w.select(B2);
    w.h.scheduler.dependenciesChanged({
      changed: B_URI,
      observedAt: 0,
      dependents: [A_URI],
    });
    w.h.detector.calls[0]?.resolve(ok());
    await settle();
    await settle();
    expect(w.h.deliveries[0]?.fingerprint).toBe(B1.fingerprint);
    expect(w.shown()).toEqual([]);
    expect(w.h.detector.calls).toHaveLength(2);
    expect(w.h.detector.calls[1]?.input.dependencies).toBe(B2);
    w.h.detector.calls[1]?.resolve(ok());
    await settle();
    await settle();
    expect(w.shown()).toHaveLength(1);
  });

  it('a hit for A+B1, then B becomes B2 before the query: nothing is returned (US2.2)', async () => {
    const first = wired(B1);
    first.h.scheduler.submit(snapshot(TEXT));
    first.h.detector.calls[0]?.resolve(ok());
    await settle();
    let current: ContextSelection = B1;
    const store = new SuggestionStore({
      scope: () => 'oneHopImports',
      currentFingerprint: () => current.fingerprint,
    });
    const second = harness((uri) => (uri === A_URI ? current : undefined), {
      store: first.h.store,
      onDelivery: (delivery) => void store.deliver(delivery),
    });
    second.scheduler.submit(snapshot(TEXT));
    await settle();
    expect(second.deliveries[0]?.source).toBe('cache');
    const q = query({ detectorVersion: second.detector.version });
    expect(store.suggestionsFor(q)).toHaveLength(1);
    current = B2;
    expect(store.suggestionsFor(q)).toEqual([]);
    expect(store.forPreview({ ...q, line: 0 })).toBeUndefined();
    expect(second.detector.calls).toHaveLength(0);
  });

  it('the obsolete success is still stored under its own key, protecting A’s current keys (US2.3)', async () => {
    const w = wired(B1);
    w.h.scheduler.submit(snapshot(TEXT));
    w.select(B2);
    const protectsBefore = w.h.protectCalls.length;
    w.h.detector.calls[0]?.resolve(ok());
    await settle();
    expect(
      w.h.lines.some(
        (l) =>
          l.includes('cache stored') &&
          l.includes(` fp ${B1.fingerprint.slice(0, 8)} `),
      ),
    ).toBe(true);
    expect(w.h.protectCalls.slice(protectsBefore)).toContain(sha256Hex(TEXT));
    expect(w.shown()).toEqual([]);
  });

  it('a single-file result shows under one-hop scope while A is unchanged (US2.4)', async () => {
    const w = wired(undefined);
    w.h.scheduler.submit(snapshot(TEXT));
    w.h.detector.calls[0]?.resolve(ok());
    await settle();
    expect(w.h.deliveries[0]?.withContext).toBeUndefined();
    // B's index entry is irrelevant to a result that summarised nothing.
    w.select(B2);
    expect(w.shown()).toHaveLength(1);
  });

  it('a context result is hidden under "Current file only" (US2.5)', async () => {
    const w = wired(B1);
    w.h.scheduler.submit(snapshot(TEXT));
    w.h.detector.calls[0]?.resolve(ok());
    await settle();
    expect(w.shown()).toHaveLength(1);
    w.setScope('currentFile');
    expect(w.shown()).toEqual([]);
  });
});

describe('deciding whether a shown result is current is fast (SC-007)', () => {
  beforeAll(() => {
    initParser();
  });

  it('takes under 1 ms (median of 20) for 8 selected dependencies over a real index', async () => {
    const deps = [...Array(8).keys()];
    const wide = `package app;\n\n${deps.map((i) => `import dep.D${i};`).join('\n')}\n\npublic class Wide {\n${deps.map((i) => `  D${i} d${i};`).join('\n')}\n}\n`;
    const files: Record<string, string> = {
      [fileUri('app/Wide.java')]: wide,
    };
    for (const i of deps) {
      files[fileUri(`dep/D${i}.java`)] =
        `package dep;\n\npublic class D${i} {\n  int v${i};\n}\n`;
    }
    const ws = await oneHopWorkspace(files);
    await ws.open(fileUri('app/Wide.java'), wide);
    // What the assembly binds as the store's `currentFingerprint`.
    const current = (contentHash: string) =>
      selectDependencies(
        { fileUri: fileUri('app/Wide.java'), contentHash },
        'oneHopImports',
        ws.index,
        DEFAULT_CONTEXT_LIMITS,
      ).selection?.fingerprint ?? contentHash;
    const hash = sha256Hex(wide);
    expect(
      selectDependencies(
        { fileUri: fileUri('app/Wide.java'), contentHash: hash },
        'oneHopImports',
        ws.index,
        DEFAULT_CONTEXT_LIMITS,
      ).selection?.candidates,
    ).toHaveLength(8);
    for (let i = 0; i < 5; i++) {
      current(hash);
    }
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      current(hash);
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const median = ((times[9] ?? 0) + (times[10] ?? 0)) / 2;
    expect(median).toBeLessThan(1);
  });
});
