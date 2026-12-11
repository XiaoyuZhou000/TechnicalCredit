import { sha256Hex } from '@/background/cache/resultCache';
import type { ContextSelection } from '@/context/dependencyContext/types';
import {
  A_URI,
  B_URI,
  HASH,
  W,
  harness,
  has,
  identity,
  ok,
  selectionFor,
  settle,
  snapshot,
} from '@/test/background/fingerprintScheduler';

/**
 * Card 21 US4: old or uncertain results never displace newer ones (FR-011, FR-015, FR-016,
 * FR-025, FR-026, constitution III as amended in v1.11.0).
 */

const TEXT = 'class A { Order order; }';

describe('protection by fingerprint (US4.1)', () => {
  it('never evicts the entry for the current content to make room for a late result', async () => {
    const texts = ['class A1 {}', 'class A2 {}', 'class A3 {}', 'class A4 {}'];
    const late = 'class A5 {}';
    const byHash = new Map<string, ContextSelection>();
    for (const text of [...texts, late]) {
      byHash.set(sha256Hex(text), selectionFor(text, [[B_URI, HASH.B1]]));
    }
    const h = harness((uri, contentHash) =>
      uri === A_URI ? byHash.get(contentHash) : undefined,
    );
    let version = 0;
    const report = (text: string) =>
      h.scheduler.submit(
        snapshot(text, { version: ++version, observedAt: version }),
      );

    // Fill the four slots with A1..A4.
    for (const text of texts) {
      report(text);
      h.detector.calls.at(-1)?.resolve(ok());
      await settle();
    }
    // Back to A1: a hit, so A1 is now the most recent and A2 the least recently used.
    report(texts[0] ?? '');
    await settle();
    const calls = h.detector.calls.length;

    // A5 starts; meanwhile A goes back to A2, which becomes the latest and the pending content.
    report(late);
    expect(h.detector.calls).toHaveLength(calls + 1);
    report(texts[1] ?? '');
    h.detector.calls.at(-1)?.resolve(ok());
    await settle();

    // A2 (least recently used, but current) was protected by its fingerprint: the pending A2
    // is a hit, with no further call.
    expect(h.protectCalls).toContain(sha256Hex(texts[1] ?? ''));
    expect(h.detector.calls).toHaveLength(calls + 1);
    expect(
      h.lines.filter((l) => l.includes('cache hit')).length,
    ).toBeGreaterThanOrEqual(2);
  });
});

describe('a dependency that couldn’t be read (US4.2)', () => {
  it('is delivered with the count for its hint, and never stored', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = harness((uri) => (uri === A_URI ? S : undefined));
    h.scheduler.submit(snapshot(TEXT));
    const updates = h.store.updates;
    h.detector.calls[0]?.resolve(ok(identity(S, [null])));
    await settle();
    expect(h.store.updates).toBe(updates);
    expect(h.events[0]?.stored).toBe(false);
    expect(has(h.lines, 'not stored (dependency unreadable)')).toBe(true);
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]?.unreadableDependencies).toBe(1);
  });
});

describe('a dependency that changed under the run (US4.3, US4.4)', () => {
  it('is stored under what was read, not shown, and decided again: a hit once the index caught up', async () => {
    const b1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const b2 = selectionFor(TEXT, [[B_URI, HASH.B2]]);
    let current = b1;
    const h = harness((uri) => (uri === A_URI ? current : undefined));
    h.scheduler.submit(snapshot(TEXT));
    expect(h.detector.calls[0]?.input.dependencies).toBe(b1);
    // B changed while A's analysis ran: it read B2. By now the index records B2 too.
    current = b2;
    h.detector.calls[0]?.resolve(ok(identity(b1, [HASH.B2])));
    await settle();

    expect(has(h.lines, 'result stale (dependency changed)')).toBe(true);
    expect(
      h.lines.some(
        (l) =>
          l.includes('cache stored') &&
          l.includes(` fp ${b2.fingerprint.slice(0, 8)} `),
      ),
    ).toBe(true);
    // Decided again at once (no cooldown here): the A+B2 result just stored is a hit.
    expect(h.detector.calls).toHaveLength(1);
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]?.source).toBe('cache');
    expect(h.events[0]?.eligible).toBe(false);
  });

  it('is decided again only once: a second stale run is stored and shown', async () => {
    const b1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    // The index never catches up: every decision still selects B1.
    const h = harness((uri) => (uri === A_URI ? b1 : undefined));
    h.scheduler.submit(snapshot(TEXT));
    h.detector.calls[0]?.resolve(ok(identity(b1, [HASH.B2])));
    await settle();
    expect(h.deliveries).toHaveLength(0);
    expect(h.detector.calls).toHaveLength(2);

    h.detector.calls[1]?.resolve(ok(identity(b1, [HASH.B2])));
    await settle();
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]?.source).toBe('detector');
    expect(h.detector.calls).toHaveLength(2);
  });

  it('waits out the cooldown before deciding again', async () => {
    const b1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = harness((uri) => (uri === A_URI ? b1 : undefined), {
      cooldownMs: 1000,
    });
    h.scheduler.submit(snapshot(TEXT));
    h.detector.calls[0]?.resolve(ok(identity(b1, [HASH.B2])));
    await settle();
    expect(h.detector.calls).toHaveLength(1);
    h.clock.advance(999);
    await settle();
    expect(h.detector.calls).toHaveLength(1);
    h.clock.advance(1);
    await settle();
    expect(h.detector.calls).toHaveLength(2);
  });

  it('gives way to a newer edit instead of being decided again', async () => {
    const b1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = harness((uri) => (uri === A_URI ? b1 : undefined));
    h.scheduler.submit(snapshot(TEXT));
    h.scheduler.submit(snapshot(`${TEXT} `, { version: 2, observedAt: 1 }));
    h.detector.calls[0]?.resolve(ok(identity(b1, [HASH.B2])));
    await settle();
    expect(h.detector.calls).toHaveLength(2);
    expect(h.detector.calls[1]?.input.content).toBe(`${TEXT} `);
  });
});

describe('what is never stored, and what still is (US4.5, US4.6)', () => {
  it('stores nothing for a failure with context', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]]);
    const h = harness((uri) => (uri === A_URI ? S : undefined));
    h.scheduler.submit(snapshot(TEXT));
    const updates = h.store.updates;
    h.detector.calls[0]?.resolve({
      ok: false,
      failure: { kind: 'failed', message: 'nope' },
    });
    await settle();
    expect(h.store.updates).toBe(updates);
    expect(h.events[0]?.stored).toBe(false);
  });

  it('stores a result whose context only hit a limit or syntax errors, under the decision’s fingerprint', async () => {
    const S = selectionFor(TEXT, [[B_URI, HASH.B1]], {
      omitted: { 'file-limit': 1 },
    });
    const h = harness((uri) => (uri === A_URI ? S : undefined));
    h.scheduler.submit(snapshot(TEXT));
    h.detector.calls[0]?.resolve(
      ok({ ...identity(S), omitted: { 'file-limit': 1, 'syntax-errors': 1 } }),
    );
    await settle();
    expect(h.events[0]?.stored).toBe(true);
    h.scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 5 });
    h.scheduler.submit(
      snapshot(TEXT, { version: 2, trigger: 'open', observedAt: 6 }),
    );
    await settle();
    expect(h.detector.calls).toHaveLength(1);
    expect(
      h.lines.some(
        (l) =>
          l.includes('cache hit') &&
          l.includes(` fp ${S.fingerprint.slice(0, 8)} `),
      ),
    ).toBe(true);
  });
});
