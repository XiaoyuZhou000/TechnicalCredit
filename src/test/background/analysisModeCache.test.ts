import {
  CACHE_FORMAT,
  CACHE_KEY_PREFIX,
  ResultCache,
  sha256Hex,
  type CacheIdentity,
} from '@/background/cache/resultCache';
import type { DetectorResult } from '@/background/detector/detector';
import type { ContextIdentity } from '@/context/dependencyContext/types';
import {
  createMemoryCacheStore,
  type MemoryCacheStore,
} from '@/test/background/memoryCacheStore';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 25 (FR-002, research R2): a cache hit gives the fresh result's mode, so entries record how
 * many imported files were summarised. Additive: the format version is unchanged, an entry
 * without the count still hits, and a count that isn't valid reads as absent, never as a miss.
 */

const A1 = sha256Hex('A1');
const A2 = sha256Hex('A2');

function identity(contentHash = A1): CacheIdentity {
  return {
    workspaceId: 'file:///w',
    fileUri: 'file:///w/app/A.java',
    contentHash,
    detectorId: 'mock',
    detectorVersion: 'mock-1',
  };
}

function context(summarised: number): ContextIdentity {
  const files = Array.from({ length: summarised }, (_, i) => ({
    uri: `file:///w/domain/D${i}.java`,
    contentHash: sha256Hex(`D${i}`),
  }));
  return {
    scope: 'oneHopImports',
    summarised: files,
    omitted: {},
    read:
      files.length > 0
        ? files
        : [{ uri: 'file:///w/domain/X.java', contentHash: sha256Hex('X') }],
    changed: 0,
    unreadable: 0,
  };
}

function ok(summarised?: number): DetectorResult {
  return {
    ok: true,
    output: {
      detectorId: 'mock',
      detectorVersion: 'mock-1',
      findings: [],
      ...(summarised !== undefined && { context: context(summarised) }),
    },
  };
}

function memory(store: MemoryCacheStore = createMemoryCacheStore()) {
  return { cache: new ResultCache({ store, now: () => 1234 }), store };
}

function summarisedOf(
  cache: ResultCache,
  contentHash = A1,
): number | undefined {
  const lookup = cache.lookup(identity(contentHash));
  if (!lookup.hit) {
    throw new Error(`expected a hit, got ${lookup.reason}`);
  }
  return lookup.entry.summarised;
}

/** Rewrites the stored scope's only entry with `summarised` set to `value`, as JSON would. */
function plant(store: MemoryCacheStore, value: unknown): void {
  const [key] = store.keys();
  const scope = store.get(key) as { entries: Record<string, unknown>[] };
  store.rawSet(key, {
    ...scope,
    entries: scope.entries.map((e) => ({ ...e, summarised: value })),
  });
}

describe('the summarised count is stored with each result (FR-002)', () => {
  it('records how many files were summarised', async () => {
    const { cache } = memory();
    await cache.store(identity(A1), ok(2));
    await cache.store(identity(A2), ok(0));
    expect(summarisedOf(cache, A1)).toBe(2);
    expect(summarisedOf(cache, A2)).toBe(0);
  });

  it('records nothing for a result without context', async () => {
    const { cache, store } = memory();
    await cache.store(identity(), ok());
    expect(summarisedOf(cache)).toBeUndefined();
    const [key] = store.keys();
    expect(JSON.stringify(store.get(key))).not.toContain('summarised');
  });

  it('keeps the count when another entry in the scope is stored', async () => {
    const { cache } = memory();
    await cache.store(identity(A1), ok(3));
    await cache.store(identity(A2), ok(1));
    expect(summarisedOf(cache, A1)).toBe(3);
    expect(summarisedOf(cache, A2)).toBe(1);
  });

  it('keeps the count across a recency rewrite after a hit', async () => {
    const { cache } = memory();
    await cache.store(identity(A1), ok(2));
    await cache.store(identity(A2), ok(0));
    // A hit on the older entry rewrites the scope to record its use.
    expect(summarisedOf(cache, A1)).toBe(2);
    await Promise.resolve();
    expect(summarisedOf(cache, A1)).toBe(2);
    expect(summarisedOf(cache, A2)).toBe(0);
  });

  it('leaves the format version as it was', () => {
    expect(CACHE_FORMAT).toBe(2);
    expect(CACHE_KEY_PREFIX).toBe('technicalCredit.resultCache.v2:');
  });
});

describe('entries without a valid count still hit (FR-002, SC-005)', () => {
  it('hits an entry written before card 25, with no count', async () => {
    const { cache, store } = memory();
    await cache.store(identity(), ok(2));
    const [key] = store.keys();
    const scope = store.get(key) as { entries: Record<string, unknown>[] };
    store.rawSet(key, {
      ...scope,
      entries: scope.entries.map((e) => {
        const old = { ...e };
        delete old.summarised;
        return old;
      }),
    });
    expect(summarisedOf(cache)).toBeUndefined();
  });

  it.each<[string, unknown]>([
    ['negative', -1],
    ['fractional', 1.5],
    ['a string', '2'],
    ['null', null],
    ['beyond a safe integer', 2 ** 60],
  ])('reads a %s count as absent and still hits', async (_, value) => {
    const { cache, store } = memory();
    await cache.store(identity(), ok(2));
    plant(store, value);
    expect(summarisedOf(cache)).toBeUndefined();
  });
});
