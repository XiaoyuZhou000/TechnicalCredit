import type { DetectorResult } from '@/background/detector/detector';
import type { DeliveredResult } from '@/background/scheduler/scheduler';
import {
  SuggestionStore,
  type SuggestionQuery,
  type TypeKeys,
} from '@/background/suggestions/suggestionStore';
import type {
  AnalysisScope,
  ContextSelection,
} from '@/context/dependencyContext/types';
import { sha256Hex } from '@/background/cache/resultCache';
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

/**
 * Card 23 US5: close, rename or delete, cancellation, a scope change, shutdown and an older
 * result arriving late never bring an obsolete suggestion back (research R8). Each case holds a
 * detector call, lets the event happen, then completes the call.
 */

const TEXT = 'class A { B b; }';
const B1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
const B2 = selectionFor(TEXT, [[B_URI, HASH.B2]]);

function wired(initial: ContextSelection | undefined) {
  let current = initial;
  let scope: AnalysisScope = 'oneHopImports';
  const store = new SuggestionStore({
    scope: () => scope,
    currentFingerprint: (_uri, contentHash) =>
      current?.fingerprint ?? contentHash,
  });
  let changes = 0;
  store.onChange(() => changes++);
  const h = harness((uri) => (uri === A_URI ? current : undefined), {
    onDelivery: (delivery) => void store.deliver(delivery),
  });
  const query: SuggestionQuery = {
    fileUri: A_URI,
    contentHash: sha256Hex(TEXT),
    detectorVersion: h.detector.version,
    lineCount: 10,
  };
  return {
    h,
    store,
    shown: () => store.suggestionsFor(query),
    changes: () => changes,
    select: (next: ContextSelection | undefined) => {
      current = next;
    },
    setScope: (next: AnalysisScope) => {
      scope = next;
    },
  };
}

const cancelled: DetectorResult = {
  ok: false,
  failure: { kind: 'cancelled' },
};

describe('late results never restore obsolete suggestions (US5)', () => {
  it('A closed, then the call completes: nothing shown, and after a reopen only if current (US5.1)', async () => {
    const w = wired(B1);
    w.h.scheduler.submit(snapshot(TEXT));
    w.h.scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 0 });
    w.store.fileClosed(A_URI);
    // B changed while A was closed.
    w.select(B2);
    w.h.detector.calls[0]?.resolve(ok());
    await settle();
    await settle();
    expect(w.shown()).toEqual([]);
    w.h.scheduler.submit(snapshot(TEXT, { version: 2, trigger: 'open' }));
    await settle();
    expect(w.shown()).toEqual([]);
  });

  it('B renamed, then the call completes: hidden (US5.2)', async () => {
    const w = wired(B1);
    w.h.scheduler.submit(snapshot(TEXT));
    // The import now resolves to another file.
    w.select(selectionFor(TEXT, [[C_URI, HASH.C1]]));
    w.h.detector.calls[0]?.resolve(ok());
    await settle();
    await settle();
    expect(w.h.deliveries).toHaveLength(1);
    expect(w.shown()).toEqual([]);
  });

  it('B deleted, then the call completes: hidden (US5.2)', async () => {
    const w = wired(B1);
    w.h.scheduler.submit(snapshot(TEXT));
    // Nothing left to select: A's current fingerprint is its own hash.
    w.select(undefined);
    w.h.detector.calls[0]?.resolve(ok());
    await settle();
    await settle();
    expect(w.h.deliveries).toHaveLength(1);
    expect(w.shown()).toEqual([]);
  });

  it('cancelled: neither shown nor stored (US5.3)', async () => {
    const w = wired(B1);
    w.h.scheduler.submit(snapshot(TEXT));
    const updates = w.h.store.updates;
    w.h.detector.calls[0]?.resolve(cancelled);
    await settle();
    expect(w.h.deliveries).toHaveLength(0);
    expect(w.h.store.updates).toBe(updates);
    expect(w.shown()).toEqual([]);
  });

  it('scope switched to current file during a one-hop call: hidden, and listeners told (US5.4)', async () => {
    const w = wired(B1);
    w.h.scheduler.submit(snapshot(TEXT));
    const heard = w.changes();
    w.setScope('currentFile');
    w.store.refresh();
    expect(w.changes()).toBe(heard + 1);
    w.h.detector.calls[0]?.resolve(ok());
    await settle();
    await settle();
    expect(w.h.deliveries[0]?.withContext).toBe(true);
    expect(w.shown()).toEqual([]);
  });

  it('shut down, then the call completes: nothing shown or stored (US5.5)', async () => {
    const w = wired(B1);
    w.h.scheduler.submit(snapshot(TEXT));
    const updates = w.h.store.updates;
    const call = w.h.detector.calls[0];
    w.h.scheduler.dispose();
    w.store.dispose();
    call?.resolve(ok());
    await settle();
    await settle();
    expect(w.h.deliveries).toHaveLength(0);
    expect(w.h.store.updates).toBe(updates);
    expect(w.shown()).toEqual([]);
  });

  it('an older result arriving after a newer one never replaces it (US5.6)', async () => {
    const releases: (() => void)[] = [];
    // Type keys that resolve when the test says, so the older delivery finishes last.
    const slowKeys: TypeKeys = () =>
      new Promise((resolve) => releases.push(() => resolve(new Map())));
    let current = B1;
    const store = new SuggestionStore({
      typeKeys: slowKeys,
      scope: () => 'oneHopImports',
      currentFingerprint: () => current.fingerprint,
    });
    const delivery = (
      fingerprint: string,
      benefit: string,
    ): DeliveredResult => {
      const result = ok();
      const findings = result.ok ? result.output.findings : [];
      return {
        workspaceId: W,
        fileUri: A_URI,
        contentHash: sha256Hex(TEXT),
        content: TEXT,
        detectorId: 'scripted',
        detectorVersion: '1',
        findings: findings.map((f) => ({
          ...f,
          result: { ...f.result, benefit },
        })),
        source: 'detector',
        withContext: true,
        fingerprint,
        mode: 'multi-file',
      };
    };
    const older = store.deliver(delivery(B1.fingerprint, 'older'));
    current = B2;
    const newer = store.deliver(delivery(B2.fingerprint, 'newer'));
    releases[1]?.();
    await newer;
    releases[0]?.();
    await older;
    const shown = store.suggestionsFor({
      fileUri: A_URI,
      contentHash: sha256Hex(TEXT),
      detectorVersion: '1',
      lineCount: 10,
    });
    expect(JSON.stringify(shown)).toContain('newer');
    expect(JSON.stringify(shown)).not.toContain('older');
    // Even with B back at B1, the dropped older delivery doesn't come back.
    current = B1;
    expect(
      store.suggestionsFor({
        fileUri: A_URI,
        contentHash: sha256Hex(TEXT),
        detectorVersion: '1',
        lineCount: 10,
      }),
    ).toEqual([]);
  });
});
