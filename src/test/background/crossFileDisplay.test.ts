import { sha256Hex } from '@/background/cache/resultCache';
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
