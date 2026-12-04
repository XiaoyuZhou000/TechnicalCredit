import type { DetectorFinding } from '@/background/detector/detector';
import { hintTitle } from '@/background/suggestions/suggestionPresenter';
import type { DeliveredResult } from '@/background/scheduler/scheduler';
import { SuggestionStore } from '@/background/suggestions/suggestionStore';
import type { AnalysisScope } from '@/context/dependencyContext/types';

/**
 * Card 20 US4 (FR-025): a result computed with one-hop context is current only under one-hop
 * scope. The check is made on every read, so switching back shows it again.
 */

const URI = 'file:///w/app/A.java';
const HASH = 'a'.repeat(64);
const VERSION = 'claude:fp-1';

const FINDING: DetectorFinding = {
  line: 2,
  result: {
    is_tc_candidate: true,
    category: 'modularity',
    benefit: 'b',
    conditions: 'c',
    signals: ['s'],
    not_tc_reason: null,
  },
};

function delivery(withContext: boolean): DeliveredResult {
  return {
    workspaceId: 'file:///w',
    fileUri: URI,
    contentHash: HASH,
    content: 'class A {}',
    detectorId: 'claude',
    detectorVersion: VERSION,
    findings: [FINDING],
    source: 'detector',
    mode: withContext ? 'multi-file' : 'single-file',
    ...(withContext && { withContext: true as const }),
  };
}

const QUERY = {
  fileUri: URI,
  contentHash: HASH,
  detectorVersion: VERSION,
  lineCount: 10,
};

describe('one-hop results in the suggestion store (US4)', () => {
  it('shows a result with context only while the scope is one-hop', async () => {
    let scope: AnalysisScope = 'oneHopImports';
    const store = new SuggestionStore({ scope: () => scope });
    await store.deliver(delivery(true));
    expect(store.suggestionsFor(QUERY)).toHaveLength(1);

    scope = 'currentFile';
    expect(store.suggestionsFor(QUERY)).toEqual([]);
    expect(store.forPreview({ ...QUERY, line: 2 })).toBeUndefined();

    scope = 'oneHopImports';
    expect(store.suggestionsFor(QUERY)).toHaveLength(1);
  });

  it('shows a result without context under either scope', async () => {
    let scope: AnalysisScope = 'currentFile';
    const store = new SuggestionStore({ scope: () => scope });
    await store.deliver(delivery(false));
    expect(store.suggestionsFor(QUERY)).toHaveLength(1);
    scope = 'oneHopImports';
    expect(store.suggestionsFor(QUERY)).toHaveLength(1);
  });

  it('reads a store built without a scope as current-file scope', async () => {
    const store = new SuggestionStore();
    await store.deliver(delivery(true));
    expect(store.suggestionsFor(QUERY)).toEqual([]);
  });
});

describe('the unreadable-dependency note (card 21, FR-025)', () => {
  it('carries the count to the suggestion and its hint title', async () => {
    const store = new SuggestionStore({ scope: () => 'oneHopImports' });
    await store.deliver({ ...delivery(true), unreadableDependencies: 2 });
    const [suggestion] = store.suggestionsFor(QUERY);
    expect(suggestion?.unreadableDependencies).toBe(2);
    expect(suggestion?.mode).toBe('multi-file');
    expect(hintTitle(false, 'multi-file', 2)).toBe(
      "$(lightbulb) TC suggestion available · multi-file · context incomplete: 2 imported files couldn't be read",
    );
    expect(hintTitle(true, 'multi-file', 1)).toBe(
      "$(beaker) Mock suggestion (not real TC advice) · multi-file · context incomplete: 1 imported file couldn't be read",
    );
  });

  it('leaves the title unchanged without it', async () => {
    const store = new SuggestionStore({ scope: () => 'oneHopImports' });
    await store.deliver(delivery(true));
    const [suggestion] = store.suggestionsFor(QUERY);
    expect(suggestion?.unreadableDependencies).toBeUndefined();
    expect(hintTitle(false, 'multi-file')).toBe(
      '$(lightbulb) TC suggestion available · multi-file',
    );
    expect(hintTitle(false, 'multi-file', 0)).toBe(
      '$(lightbulb) TC suggestion available · multi-file',
    );
  });
});
