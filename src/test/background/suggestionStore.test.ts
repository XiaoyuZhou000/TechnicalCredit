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
    mode: 'single-file',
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
    new Map(
      [...Array(40).keys()].map((l) => {
        const key = `k${l}:${content.length}`;
        return [l, { key, fallback: key }];
      }),
    ),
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

  it('marks suggestions as mock exactly when the mock detector produced them (US6)', async () => {
    const store = new SuggestionStore({ typeKeys: lineKeys });
    const MOCK = 'mock:mock-1';
    await store.deliver(delivery({ detectorVersion: MOCK }));
    expect(
      store.suggestionsFor(query({ detectorVersion: MOCK })).map((s) => s.mock),
    ).toEqual([true, true]);

    // Only the prefix counts: a real version merely containing "mock" is real.
    const REAL = 'claude:mock-free-1';
    await store.deliver(delivery({ detectorVersion: REAL }));
    expect(
      store.suggestionsFor(query({ detectorVersion: REAL })).map((s) => s.mock),
    ).toEqual([false, false]);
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

describe('SuggestionStore: handled findings and pending previews (card 17 US5)', () => {
  /**
   * Keys the type at line 2 by a marker, as if its code were that marker; `broken` gives only
   * line keys, as when the file has a syntax error.
   */
  const keyedBy =
    (marker: string, broken = false): TypeKeys =>
    () =>
      Promise.resolve(
        new Map([
          [
            2,
            broken
              ? { key: 'line:class A', fallback: 'line:class A' }
              : { key: `type:${marker}`, fallback: 'line:class A' },
          ],
          [9, { key: 'type:other', fallback: 'line:class B' }],
        ]),
      );
  const id = (marker: string) => ({
    key: `type:${marker}`,
    fallback: 'line:class A',
  });

  it('hides a handled finding by type and category, across later deliveries', async () => {
    const store = new SuggestionStore({ typeKeys: keyedBy('same') });
    await store.deliver(delivery());
    const [first] = store.suggestionsFor(query());
    expect(first.typeIdentity).toEqual(id('same'));

    store.markHandled(URI, id('same'), 'modularity');
    await store.deliver(delivery({ contentHash: 'c'.repeat(64) }));

    const later = store.suggestionsFor(query({ contentHash: 'c'.repeat(64) }));
    expect(
      later.map((s) => [s.line, s.findings.map((f) => f.result.category)]),
    ).toEqual([
      [2, ['abstraction']],
      [9, ['modularity']],
    ]);
  });

  it('drops a suggestion whose findings are all handled', async () => {
    const store = new SuggestionStore({ typeKeys: keyedBy('same') });
    await store.deliver(delivery());
    store.markHandled(URI, id('same'), 'modularity');
    store.markHandled(URI, id('same'), 'abstraction');
    expect(store.suggestionsFor(query()).map((s) => s.line)).toEqual([9]);
  });

  it("brings a handled finding back once its type's code changes", async () => {
    const store = new SuggestionStore({ typeKeys: keyedBy('before') });
    await store.deliver(delivery());
    store.markHandled(URI, id('before'), 'modularity');

    const edited = new SuggestionStore({ typeKeys: keyedBy('after') });
    edited.markHandled(URI, id('before'), 'modularity');
    await edited.deliver(delivery());
    expect(edited.suggestionsFor(query())[0].findings).toHaveLength(2);
  });

  it('keeps a handled finding hidden when a syntax error leaves only line keys (PR #22 review)', async () => {
    const store = new SuggestionStore({ typeKeys: keyedBy('same', true) });
    store.markHandled(URI, id('same'), 'modularity');
    await store.deliver(delivery());
    expect(
      store.suggestionsFor(query())[0].findings.map((f) => f.result.category),
    ).toEqual(['abstraction']);
  });

  it('hides every suggestion of a file while it has pending previews, and notifies', async () => {
    const store = new SuggestionStore({ typeKeys: lineKeys });
    await store.deliver(delivery());
    const heard = jest.fn();
    store.onChange(heard);

    store.setPendingPreviews(URI, 2);
    expect(store.suggestionsFor(query())).toEqual([]);
    expect(store.forPreview({ ...query(), line: 2 })).toBeUndefined();

    store.setPendingPreviews(URI, 0);
    expect(store.suggestionsFor(query())).toHaveLength(2);
    expect(heard).toHaveBeenCalledTimes(2);
  });
});
