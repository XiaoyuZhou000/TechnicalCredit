import type { DetectorFinding } from '@/background/detector/detector';
import type { DeliveredResult } from '@/background/scheduler/scheduler';
import type { TCCategory } from '@/comment/tcResult';
import {
  SuggestionStore,
  type SuggestionQuery,
  type TypeKeys,
} from '@/background/suggestions/suggestionStore';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 17 (ARCHITECTURE.md, "Background suggestions (card 17)"): the one delivery boundary. It
 * keeps the latest result per file and decides on every read whether it is still current.
 */

const URI = 'file:///w/A.java';
const HASH = 'a'.repeat(64);
const VERSION = 'claude:fp-1';

function finding(
  line: number,
  category: TCCategory = 'modularity',
): DetectorFinding {
  return {
    line,
    result: {
      is_tc_candidate: true,
      category,
      benefit: 'b',
      conditions: 'c',
      signals: ['s'],
      not_tc_reason: null,
    },
  };
}

function delivery(overrides: Partial<DeliveredResult> = {}): DeliveredResult {
  return {
    workspaceId: 'file:///w',
    fileUri: URI,
    contentHash: HASH,
    content: 'class A {}',
    detectorId: 'technicalcredit',
    detectorVersion: VERSION,
    findings: [finding(2), finding(2, 'abstraction'), finding(9)],
    source: 'detector',
    ...overrides,
  };
}

function query(overrides: Partial<SuggestionQuery> = {}): SuggestionQuery {
  return {
    fileUri: URI,
    contentHash: HASH,
    detectorVersion: VERSION,
    lineCount: 20,
    ...overrides,
  };
}

/** Each finding line is its own type, keyed by the line. */
const lineKeys: TypeKeys = (content) =>
  Promise.resolve(
    new Map([...Array(40).keys()].map((l) => [l, `k${l}:${content.length}`])),
  );

describe('SuggestionStore: what is shown', () => {
  it("returns one suggestion per type line, grouping that line's findings", async () => {
    const store = new SuggestionStore({ typeKeys: lineKeys });
    await store.deliver(delivery());
    const suggestions = store.suggestionsFor(query());
    expect(suggestions.map((s) => [s.line, s.findings.length])).toEqual([
      [2, 2],
      [9, 1],
    ]);
    expect(suggestions[0]).toMatchObject({
      fileUri: URI,
      mock: false,
      identity: { contentHash: HASH, detectorVersion: VERSION },
    });
  });

  it('shows nothing for a result with no findings', async () => {
    const store = new SuggestionStore({ typeKeys: lineKeys });
    await store.deliver(delivery({ findings: [] }));
    expect(store.suggestionsFor(query())).toEqual([]);
  });

  it('gives the same suggestions for a fresh result and a cache hit of the same content', async () => {
    const fresh = new SuggestionStore({ typeKeys: lineKeys });
    const cached = new SuggestionStore({ typeKeys: lineKeys });
    await fresh.deliver(delivery());
    await cached.deliver(delivery({ source: 'cache' }));
    expect(cached.suggestionsFor(query())).toEqual(
      fresh.suggestionsFor(query()),
    );
  });

  it('notifies on a delivery', async () => {
    const store = new SuggestionStore({ typeKeys: lineKeys });
    const heard = jest.fn();
    store.onChange(heard);
    await store.deliver(delivery());
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('keeps only the latest delivery when an older one finishes its type keys later', async () => {
    let releaseOld: () => void = () => undefined;
    const slowFirst: TypeKeys = (content) =>
      content === 'old'
        ? new Promise((resolve) => {
            releaseOld = () => resolve(new Map());
          })
        : Promise.resolve(new Map());
    const store = new SuggestionStore({ typeKeys: slowFirst });
    const old = store.deliver(
      delivery({ content: 'old', contentHash: 'o'.repeat(64) }),
    );
    await store.deliver(delivery({ content: 'new' }));
    releaseOld();
    await old;
    expect(store.suggestionsFor(query())).toHaveLength(2);
    expect(
      store.suggestionsFor(query({ contentHash: 'o'.repeat(64) })),
    ).toEqual([]);
  });
});

describe('SuggestionStore: never for changed content (US-09)', () => {
  it('shows nothing when the document hash differs, fresh or cached', async () => {
    const store = new SuggestionStore({ typeKeys: lineKeys });
    await store.deliver(delivery({ source: 'cache' }));
    expect(
      store.suggestionsFor(query({ contentHash: 'b'.repeat(64) })),
    ).toEqual([]);
  });

  it('shows nothing when the active detector version differs', async () => {
    const store = new SuggestionStore({ typeKeys: lineKeys });
    await store.deliver(delivery());
    expect(
      store.suggestionsFor(query({ detectorVersion: 'claude:fp-2' })),
    ).toEqual([]);
  });

  it('drops a suggestion whose line is outside the document', async () => {
    const store = new SuggestionStore({ typeKeys: lineKeys });
    await store.deliver(delivery());
    expect(
      store.suggestionsFor(query({ lineCount: 5 })).map((s) => s.line),
    ).toEqual([2]);
  });

  it('forgets a closed file, so nothing comes back for different content', async () => {
    const store = new SuggestionStore({ typeKeys: lineKeys });
    await store.deliver(delivery());
    store.fileClosed(URI);
    expect(store.suggestionsFor(query())).toEqual([]);
    expect(
      store.suggestionsFor(query({ contentHash: 'b'.repeat(64) })),
    ).toEqual([]);
  });

  it('checks again for a preview: only a current suggestion at that line is returned', async () => {
    const store = new SuggestionStore({ typeKeys: lineKeys });
    await store.deliver(delivery());
    expect(store.forPreview({ ...query(), line: 2 })?.findings).toHaveLength(2);
    expect(store.forPreview({ ...query(), line: 3 })).toBeUndefined();
    expect(
      store.forPreview({ ...query({ contentHash: 'b'.repeat(64) }), line: 2 }),
    ).toBeUndefined();
    expect(
      store.forPreview({
        ...query({ detectorVersion: 'mock:mock-1' }),
        line: 2,
      }),
    ).toBeUndefined();
  });
});
