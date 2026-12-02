import {
  CACHE_KEY_PREFIX,
  ResultCache,
  sha256Hex,
} from '@/background/cache/resultCache';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';
import {
  A_URI,
  HASH,
  B_URI,
  W,
  harness,
  ok,
  selectionFor,
  settle,
  snapshot,
} from '@/test/background/fingerprintScheduler';

/**
 * Card 21 US3: the single-file cache keeps working. A single-file analysis is filed under A's
 * content hash exactly as before card 21, and a scope holding context results stays readable by
 * the cache's unchanged validator (FR-002, FR-017, SC-003).
 */

const TEXTS = ['class A {}', 'class A { int x; }', 'class A { int y; }'];

describe('the single-file cache across card 21 (US3)', () => {
  it('files single-file results under the content hash, and they still hit on reopen (US3.1, US3.2)', async () => {
    const shared = createMemoryCacheStore();
    const first = harness(() => undefined, { store: shared });
    for (const [i, text] of TEXTS.entries()) {
      first.scheduler.submit(snapshot(text, { version: i + 1, observedAt: i }));
      first.detector.calls[i]?.resolve(ok());
      await settle();
    }
    expect(first.detector.calls).toHaveLength(TEXTS.length);

    // Every stored key is the content's own SHA-256: nothing about single-file storage moved.
    const [key] = shared.keys();
    const value = key === undefined ? undefined : shared.get(key);
    const stored = (value as { entries: { contentHash: string }[] }).entries
      .map((e) => e.contentHash)
      .sort();
    expect(stored).toEqual(TEXTS.map(sha256Hex).sort());

    // A fresh scheduler, as after a restart, hits each one with no call.
    const second = harness(() => undefined, { store: shared });
    for (const [i, text] of TEXTS.entries()) {
      second.scheduler.submit(
        snapshot(text, {
          version: 10 + i,
          trigger: 'open',
          observedAt: 10 + i,
        }),
      );
      await settle();
      second.scheduler.closed({
        workspaceId: W,
        fileUri: A_URI,
        observedAt: 20 + i,
      });
    }
    expect(second.detector.calls).toHaveLength(0);
    expect(second.lines.filter((l) => l.includes('cache hit'))).toHaveLength(
      TEXTS.length,
    );
  });

  it('keeps a mixed scope readable by the unchanged cache, and never answers a single-file lookup with a context result (US3.3)', async () => {
    const shared = createMemoryCacheStore();
    const text = TEXTS[0] ?? '';
    const S = selectionFor(text, [[B_URI, HASH.B1]]);
    const oneHop = harness(() => S, { store: shared });
    oneHop.scheduler.submit(snapshot(text));
    oneHop.detector.calls[0]?.resolve(ok());
    await settle();

    const single = harness(() => undefined, { store: shared });
    single.scheduler.submit(snapshot(text, { version: 2, observedAt: 1 }));
    expect(single.detector.calls).toHaveLength(1);
    single.detector.calls[0]?.resolve(ok());
    await settle();

    // A fresh cache, with card 16A's validator as it is, reads both entries back.
    const cache = new ResultCache({ store: shared, now: () => 0 });
    const identityWith = (contentHash: string) => ({
      workspaceId: W,
      fileUri: A_URI,
      contentHash,
      detectorId: 'scripted',
      detectorVersion: '1',
    });
    expect(cache.lookup(identityWith(S.fingerprint)).hit).toBe(true);
    expect(cache.lookup(identityWith(sha256Hex(text))).hit).toBe(true);
    expect(shared.keys().every((k) => k.startsWith(CACHE_KEY_PREFIX))).toBe(
      true,
    );
  });
});
