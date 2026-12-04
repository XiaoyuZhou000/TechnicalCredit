import type { ContextStatus } from '@/background/scheduler/scheduler';
import type { AnalysisMode } from '@/comment/analysisMode';
import type {
  ContextIdentity,
  ContextSelection,
} from '@/context/dependencyContext/types';
import {
  A_URI,
  B_URI,
  C_URI,
  HASH,
  W,
  harness,
  identity,
  ok,
  selectionFor,
  settle,
  snapshot,
} from '@/test/background/fingerprintScheduler';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 25 US1 (FR-001 to FR-003, FR-007): every delivery carries the mode of the analysis that
 * produced it, and a cache hit gives the same mode as the fresh result it stands for.
 */

const TEXT = 'class A { Order order; }';

function setup(
  selection: ContextSelection | undefined,
  status?: ContextStatus,
) {
  return harness((uri) => (uri === A_URI ? selection : undefined), {
    ...(status !== undefined && { contextStatus: () => status }),
  });
}

type Setup = ReturnType<typeof setup>;

/** Analyses A once, answering with `result`, then reopens it so the cache answers. */
async function freshThenHit(
  h: Setup,
  result: ReturnType<typeof ok>,
): Promise<{ fresh?: AnalysisMode; hit?: AnalysisMode }> {
  h.scheduler.submit(snapshot(TEXT));
  h.detector.calls[0]?.resolve(result);
  await settle();
  const fresh = h.deliveries.at(-1);
  h.scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 5 });
  h.scheduler.submit(
    snapshot(TEXT, { version: 2, trigger: 'open', observedAt: 6 }),
  );
  await settle();
  expect(h.detector.calls).toHaveLength(1);
  const hit = h.deliveries.at(-1);
  expect(fresh?.source).toBe('detector');
  expect(hit?.source).toBe('cache');
  return { fresh: fresh?.mode, hit: hit?.mode };
}

/** A real run's identity for a selection whose files all had syntax errors: read, not summarised. */
function nothingSummarised(selection: ContextSelection): ContextIdentity {
  return { ...identity(selection), summarised: [] };
}

describe('a single-file analysis (US1.1)', () => {
  it('is single-file with no context hook at all', async () => {
    const h = setup(undefined);
    expect(await freshThenHit(h, ok())).toEqual({
      fresh: 'single-file',
      hit: 'single-file',
    });
  });

  it('is single-file under current-file scope', async () => {
    const h = setup(undefined, 'off');
    expect(await freshThenHit(h, ok())).toEqual({
      fresh: 'single-file',
      hit: 'single-file',
    });
  });
});

describe('a multi-file analysis (US1.2)', () => {
  it('is multi-file when the run summarised imported files', async () => {
    const S = selectionFor(TEXT, [
      [B_URI, HASH.B1],
      [C_URI, HASH.C1],
    ]);
    const h = setup(S, 'on');
    expect(await freshThenHit(h, ok(identity(S)))).toEqual({
      fresh: 'multi-file',
      hit: 'multi-file',
    });
  });

  it('is multi-file for the mock, which carries a selection but reports no context (US1.7, FR-007)', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = setup(S, 'on');
    expect(await freshThenHit(h, ok())).toEqual({
      fresh: 'multi-file',
      hit: 'multi-file',
    });
  });

  it('marks the delivery as carrying context, as before', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = setup(S, 'on');
    await freshThenHit(h, ok(identity(S)));
    expect(h.deliveries.every((d) => d.withContext === true)).toBe(true);
  });
});

describe('multi-file requested, nothing usable (US1.3, US1.4)', () => {
  it('is single-file (no usable imports) when no import gave a selection', async () => {
    const h = setup(undefined, 'on');
    expect(await freshThenHit(h, ok())).toEqual({
      fresh: 'single-file-no-imports',
      hit: 'single-file-no-imports',
    });
  });

  it('is single-file (no usable imports) when the selection summarised nothing, fresh and from the cache', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = setup(S, 'on');
    expect(await freshThenHit(h, ok(nothingSummarised(S)))).toEqual({
      fresh: 'single-file-no-imports',
      hit: 'single-file-no-imports',
    });
  });

  it('is single-file (no usable imports) while the index is behind for this content', async () => {
    const h = setup(undefined, 'index-behind');
    h.scheduler.submit(snapshot(TEXT));
    h.detector.calls[0]?.resolve(ok());
    await settle();
    expect(h.deliveries.at(-1)?.mode).toBe('single-file-no-imports');
  });
});

describe('cache entries from before card 25 (US1.6)', () => {
  it('reads an entry with context and no count as multi-file, and still hits', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = setup(S, 'on');
    h.scheduler.submit(snapshot(TEXT));
    h.detector.calls[0]?.resolve(ok(nothingSummarised(S)));
    await settle();
    // Drop the count, as an earlier version of the extension would have written the entry.
    const [key] = h.store.keys();
    const scope = h.store.get(key) as { entries: Record<string, unknown>[] };
    h.store.rawSet(key, {
      ...scope,
      entries: scope.entries.map((e) => {
        const old = { ...e };
        delete old.summarised;
        return old;
      }),
    });
    h.scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 5 });
    h.scheduler.submit(
      snapshot(TEXT, { version: 2, trigger: 'open', observedAt: 6 }),
    );
    await settle();
    expect(h.detector.calls).toHaveLength(1);
    expect(h.deliveries.at(-1)).toMatchObject({
      source: 'cache',
      mode: 'multi-file',
    });
  });
});
