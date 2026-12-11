import type { ContextSelection } from '@/context/dependencyContext/types';
import {
  A_URI,
  B_URI,
  C_URI,
  HASH,
  W,
  harness,
  has,
  ok,
  selectionFor,
  settle,
  snapshot,
} from '@/test/background/fingerprintScheduler';

/**
 * Card 21 US1 and US2: results are filed under the analysis fingerprint, so a changed dependency
 * is a miss for an unchanged A, returning to an earlier dependency snapshot is a hit, and results
 * with context are stored and reused (FR-001 to FR-013, SC-001, SC-002).
 */

const TEXT = 'class A { Order order; }';

/** A harness whose selection for A is whatever `current` holds when a decision asks. */
function withSelection(initial: ContextSelection | undefined) {
  let current = initial;
  const h = harness((uri) => (uri === A_URI ? current : undefined));
  return {
    ...h,
    set(next: ContextSelection | undefined) {
      current = next;
    },
  };
}

/** Close and reopen A with the same text: a first report, so a fresh cache decision. */
async function decideAgain(
  h: ReturnType<typeof withSelection>,
  version: number,
): Promise<void> {
  h.scheduler.closed({
    workspaceId: W,
    fileUri: A_URI,
    observedAt: version * 10,
  });
  h.scheduler.submit(
    snapshot(TEXT, { version, trigger: 'open', observedAt: version * 10 + 1 }),
  );
  await settle();
}

describe('a changed dependency means a fresh answer (US1)', () => {
  it('misses for A+B2 after A+B1 was cached, and hits again when B returns to B1 (US1.1, US1.2)', async () => {
    const b1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const b2 = selectionFor(TEXT, [[B_URI, HASH.B2]]);
    const h = withSelection(b1);
    h.scheduler.submit(snapshot(TEXT));
    expect(h.detector.calls).toHaveLength(1);
    h.detector.calls[0]?.resolve(ok());
    await settle();

    // B is now B2; A's text is the same.
    h.set(b2);
    await decideAgain(h, 2);
    const callsAfterB2 = h.detector.calls.length;
    expect(h.detector.calls.at(-1)?.input.content).toBe(TEXT);
    expect(h.detector.calls.at(-1)?.input.dependencies).toBe(b2);
    h.detector.calls.at(-1)?.resolve(ok());
    await settle();

    // Back to B1: a hit for the A+B1 result, with no call.
    h.set(b1);
    await decideAgain(h, 4);
    expect(h.detector.calls).toHaveLength(callsAfterB2);
    expect(
      h.lines.some(
        (l) =>
          l.includes('cache hit') &&
          l.includes(` fp ${b1.fingerprint.slice(0, 8)} `),
      ),
    ).toBe(true);
  });

  it('misses when the selected set changes (US1.3)', async () => {
    const both = selectionFor(TEXT, [
      [B_URI, HASH.B1],
      [C_URI, HASH.C1],
    ]);
    const onlyB = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = withSelection(both);
    h.scheduler.submit(snapshot(TEXT));
    h.detector.calls[0]?.resolve(ok());
    await settle();
    h.set(onlyB);
    await decideAgain(h, 2);
    expect(h.detector.calls.at(-1)?.input.dependencies).toBe(onlyB);
  });

  it('hits for the same files selected in another order (US1.4)', async () => {
    const forward = selectionFor(TEXT, [
      [B_URI, HASH.B1],
      [C_URI, HASH.C1],
    ]);
    const backward = selectionFor(TEXT, [
      [C_URI, HASH.C1],
      [B_URI, HASH.B1],
    ]);
    expect(backward.fingerprint).toBe(forward.fingerprint);
    const h = withSelection(forward);
    h.scheduler.submit(snapshot(TEXT));
    h.detector.calls[0]?.resolve(ok());
    await settle();
    h.set(backward);
    await decideAgain(h, 2);
    // A hit for the reordered selection: still the one call.
    expect(h.detector.calls).toHaveLength(1);
    expect(has(h.lines, 'cache hit')).toBe(true);
  });

  it('logs only the selected count and a fingerprint prefix (FR-020)', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = withSelection(S);
    h.scheduler.submit(snapshot(TEXT));
    const lines = h.lines.filter((l) => l.includes('cache miss'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/ deps=1 fp [0-9a-f]{8} /);
    expect(lines[0]).not.toContain(B_URI);
  });
});

describe('results with context are cached and reused (US2)', () => {
  it('stores a result with context under its fingerprint (US2.1)', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = withSelection(S);
    h.scheduler.submit(snapshot(TEXT));
    h.detector.calls[0]?.resolve(ok());
    await settle();
    expect(h.events[0]?.stored).toBe(true);
    expect(
      h.lines.some((l) =>
        new RegExp(
          `cache stored 1 findings .* deps=1 fp ${S.fingerprint.slice(0, 8)} `,
        ).test(l),
      ),
    ).toBe(true);
    expect(has(h.lines, 'not stored')).toBe(false);
  });

  it('serves an unchanged reopen from the cache, marked as carrying context (US2.2, US2.5)', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = withSelection(S);
    h.scheduler.submit(snapshot(TEXT));
    h.detector.calls[0]?.resolve(ok());
    await settle();
    h.scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 5 });
    h.scheduler.submit(
      snapshot(TEXT, { version: 2, trigger: 'open', observedAt: 6 }),
    );
    await settle();
    expect(h.detector.calls).toHaveLength(1);
    const hit = h.deliveries.at(-1);
    expect(hit?.source).toBe('cache');
    expect(hit?.withContext).toBe(true);
  });

  it('treats an unchanged save as a repeat: no lookup and no call (US2.4)', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = withSelection(S);
    const A = snapshot(TEXT);
    h.scheduler.submit(A);
    h.detector.calls[0]?.resolve(ok());
    await settle();
    const reads = h.store.gets;
    h.scheduler.submit({ ...A, trigger: 'save', observedAt: 1 });
    await settle();
    expect(h.store.gets).toBe(reads);
    expect(h.detector.calls).toHaveLength(1);
  });
});
