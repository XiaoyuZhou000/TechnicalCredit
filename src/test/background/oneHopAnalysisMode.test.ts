import { hintTitle } from '@/background/suggestions/suggestionPresenter';
import { markerLabel, type AnalysisMode } from '@/comment/analysisMode';
import { MOCK_SUGGESTION_COMMENT } from '@/comment/formatComment';
import type { AnalysisScope } from '@/context/dependencyContext/types';
import {
  fixture,
  flush,
  startE2E,
  type E2EDoc,
} from '@/test/background/endToEndHarness';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { fileUri } from '@/test/background/memoryWorkspace';
import { SERVICE, oneHopWorkspace } from '@/test/context/oneHopWorkspace';
import { initParser } from '@/test/context/parserSetup';
import { answer, candidate } from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 25 through the real assembly and card 19 index: every preview's last field, and every
 * hint title, state the mode of the analysis behind them (US1, US2, US5; FR-004 to FR-009,
 * FR-019, FR-020).
 */

beforeAll(() => {
  initParser();
});

const SERVICE_PATH = 'app/OrderService.java';
/** Imports only `java.util`, so no import resolves to a workspace file. */
const PLAIN_PATH = 'app/MultiType.java';
const PLAIN_TEXT = fixture('MultiType.java');
/** Its only import is `broken/Broken.java`, which has syntax errors: selected, never summarised. */
const BROKEN_USER_PATH = 'app/UsesBroken.java';
const BROKEN_USER_TEXT = [
  'package app;',
  '',
  'import broken.Broken;',
  '',
  'public class UsesBroken {',
  '  private Broken broken;',
  '}',
  '',
].join('\n');
/** Past A's quiet period and its cooldown, so whatever is pending has started. */
const LONG = 15_000;

const LABEL_PATTERN = /^\s*mode: '/;

async function setup(
  options: {
    scope?: () => AnalysisScope;
    mock?: boolean;
  } = {},
) {
  const clock = createFakeTimers();
  const ws = await oneHopWorkspace(
    {
      [fileUri(PLAIN_PATH)]: PLAIN_TEXT,
      [fileUri(BROKEN_USER_PATH)]: BROKEN_USER_TEXT,
    },
    { now: () => clock.now() },
  );
  let scope: AnalysisScope = 'oneHopImports';
  const e2e = startE2E({
    clock,
    script: { abstraction: answer(candidate('abstraction')) },
    ...(options.mock === true && { mode: 'mock' as const }),
    context: {
      index: ws.index,
      readText: ws.readText,
      scope: options.scope ?? (() => scope),
    },
  });
  return {
    ws,
    e2e,
    setScope(next: AnalysisScope) {
      scope = next;
    },
    async open(path: string, text?: string): Promise<E2EDoc> {
      const doc = e2e.open(
        path,
        text ?? (path === SERVICE_PATH ? ws.files.get(SERVICE) : undefined),
      );
      await e2e.tick(LONG);
      await flush(50);
      return doc;
    },
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Previews the first hint and returns each previewed comment's lines. */
async function previewFirst(s: Setup, doc: E2EDoc): Promise<string[][]> {
  const [suggestion] = s.e2e.visible(doc);
  expect(suggestion).toBeDefined();
  expect(await s.e2e.click(doc, suggestion?.line ?? 0)).toBe('previewed');
  return s.e2e.previews
    .itemsFor(doc.fileUri)
    .map((item) => [...(item.lines ?? [])]);
}

/** Each comment carries exactly one marker, as its last field, with every other line untouched. */
function expectMarker(comments: string[][], mode: AnalysisMode): void {
  expect(comments.length).toBeGreaterThan(0);
  for (const lines of comments) {
    expect(lines.filter((l) => LABEL_PATTERN.test(l))).toHaveLength(1);
    expect(lines.at(-2)?.trim()).toBe(`mode: '${markerLabel(mode)}',`);
    expect(lines.at(-1)?.trim()).toBe('})');
    const fields = lines.map((l) => l.trim().split(':')[0]);
    expect(fields.indexOf('benefit')).toBeLessThan(fields.indexOf('category'));
    expect(fields.indexOf('signals')).toBeLessThan(fields.indexOf('mode'));
  }
}

/** The hint title the lens draws for the first suggestion. */
function firstTitle(s: Setup, doc: E2EDoc): string {
  const [suggestion] = s.e2e.visible(doc);
  if (suggestion === undefined) {
    throw new Error('no hint');
  }
  return hintTitle(
    suggestion.mock,
    suggestion.mode,
    suggestion.unreadableDependencies,
  );
}

describe('every new comment says how it was produced (US1)', () => {
  it('is single-file under current-file scope, in the preview and the hint (US1.1, US1.8)', async () => {
    const s = await setup({ scope: () => 'currentFile' });
    const doc = await s.open(SERVICE_PATH);
    expect(firstTitle(s, doc)).toBe(
      '$(lightbulb) TC suggestion available · single-file',
    );
    expectMarker(await previewFirst(s, doc), 'single-file');
  });

  it('is multi-file when imported files were summarised (US1.2, US1.8)', async () => {
    const s = await setup();
    const doc = await s.open(SERVICE_PATH);
    expect(firstTitle(s, doc)).toBe(
      '$(lightbulb) TC suggestion available · multi-file',
    );
    expectMarker(await previewFirst(s, doc), 'multi-file');
  });

  it('is single-file (no usable imports) when no import resolves to a workspace file (US1.3)', async () => {
    const s = await setup();
    const doc = await s.open(PLAIN_PATH, PLAIN_TEXT);
    expect(firstTitle(s, doc)).toBe(
      '$(lightbulb) TC suggestion available · single-file (no usable imports)',
    );
    expectMarker(await previewFirst(s, doc), 'single-file-no-imports');
  });

  it('is single-file (no usable imports) when the only import has syntax errors, fresh and from the cache (US1.4, US1.5)', async () => {
    const s = await setup();
    const doc = await s.open(BROKEN_USER_PATH, BROKEN_USER_TEXT);
    expect(s.e2e.started()).toBe(1);
    expect(firstTitle(s, doc)).toContain('· single-file (no usable imports)');
    expectMarker(await previewFirst(s, doc), 'single-file-no-imports');

    s.e2e.close(doc);
    const again = await s.open(BROKEN_USER_PATH, BROKEN_USER_TEXT);
    expect(s.e2e.started()).toBe(1);
    expect(s.e2e.latest(again)?.source).toBe('cache');
    expect(firstTitle(s, again)).toContain('· single-file (no usable imports)');
    expectMarker(await previewFirst(s, again), 'single-file-no-imports');
  });

  it('gives a reopen served from the cache the fresh result’s marker (US1.5)', async () => {
    const s = await setup();
    const doc = await s.open(SERVICE_PATH);
    s.e2e.close(doc);
    const again = await s.open(SERVICE_PATH);
    expect(s.e2e.started()).toBe(1);
    expect(s.e2e.latest(again)?.source).toBe('cache');
    expect(firstTitle(s, again)).toContain('· multi-file');
    expectMarker(await previewFirst(s, again), 'multi-file');
  });

  it('keeps the mock line first and still marks the mode (US1.7, FR-007)', async () => {
    const s = await setup({ mock: true });
    const doc = await s.open(SERVICE_PATH);
    expect(firstTitle(s, doc)).toBe(
      '$(beaker) Mock suggestion (not real TC advice) · multi-file',
    );
    const comments = await previewFirst(s, doc);
    for (const lines of comments) {
      expect(lines[0]?.trim()).toBe(MOCK_SUGGESTION_COMMENT);
    }
    expectMarker(comments, 'multi-file');
  });
});

/** What the cache has answered or been asked: a settings switch must leave it untouched. */
function cacheActivity(s: Setup) {
  const { hits, misses, stored } = s.e2e.assembly.cache.stats();
  return { hits, misses, stored, started: s.e2e.started() };
}

/** A settings switch, as the composition root reports it. */
function switchScope(s: Setup, next: AnalysisScope): void {
  s.setScope(next);
  s.e2e.assembly.contextChanged();
}

describe('the marker follows the analysis, not today’s setting (US2)', () => {
  it('keeps a single-file result single-file after one-hop is switched on, and starts nothing (US2.1, FR-020)', async () => {
    const s = await setup();
    switchScope(s, 'currentFile');
    const doc = await s.open(SERVICE_PATH);
    expect(firstTitle(s, doc)).toContain('· single-file');
    const before = cacheActivity(s);

    switchScope(s, 'oneHopImports');
    await s.e2e.tick(LONG);
    await flush(50);
    expect(cacheActivity(s)).toEqual(before);
    expect(firstTitle(s, doc)).toBe(
      '$(lightbulb) TC suggestion available · single-file',
    );
    expectMarker(await previewFirst(s, doc), 'single-file');
  });

  it('keeps the multi-file marker when the scope narrows between preview and Accept (US2.2)', async () => {
    const s = await setup();
    const doc = await s.open(SERVICE_PATH);
    const comments = await previewFirst(s, doc);
    expectMarker(comments, 'multi-file');

    switchScope(s, 'currentFile');
    for (const id of s.e2e.pendingIds(doc)) {
      s.e2e.accept(doc, id);
    }
    expect(s.e2e.pendingIds(doc)).toEqual([]);
    const marked = doc.lines().filter((l) => LABEL_PATTERN.test(l));
    expect(marked).toHaveLength(comments.length);
    for (const line of marked) {
      expect(line.trim()).toBe("mode: 'multi-file',");
    }
  });

  it('hides a multi-file hint under current-file scope and shows it again, still multi-file, when one-hop returns (US2.3, FR-020)', async () => {
    const s = await setup();
    const doc = await s.open(SERVICE_PATH);
    expect(firstTitle(s, doc)).toContain('· multi-file');
    const before = cacheActivity(s);

    switchScope(s, 'currentFile');
    await s.e2e.tick(LONG);
    await flush(50);
    expect(s.e2e.visible(doc)).toEqual([]);

    switchScope(s, 'oneHopImports');
    await s.e2e.tick(LONG);
    await flush(50);
    expect(cacheActivity(s)).toEqual(before);
    expect(firstTitle(s, doc)).toBe(
      '$(lightbulb) TC suggestion available · multi-file',
    );
  });
});

describe('everything else about the comment stays as it was (US5)', () => {
  it.each<[string, AnalysisScope, AnalysisMode]>([
    ['multi-file', 'oneHopImports', 'multi-file'],
    ['single-file', 'currentFile', 'single-file'],
  ])(
    'Dismiss removes a %s preview whole, marker included (US5.2, FR-006)',
    async (_, scope, mode) => {
      const s = await setup({ scope: () => scope });
      const doc = await s.open(SERVICE_PATH);
      const before = doc.getText();
      expectMarker(await previewFirst(s, doc), mode);
      for (const id of s.e2e.pendingIds(doc)) {
        s.e2e.dismiss(doc, id);
      }
      expect(doc.getText()).toBe(before);
    },
  );

  it('Accept keeps every field and the marker (US5.1, FR-006)', async () => {
    const s = await setup({ scope: () => 'currentFile' });
    const doc = await s.open(SERVICE_PATH);
    const comments = await previewFirst(s, doc);
    for (const id of s.e2e.pendingIds(doc)) {
      s.e2e.accept(doc, id);
    }
    const text = doc.getText();
    for (const lines of comments) {
      expect(text).toContain(lines.join('\n'));
    }
  });

  it('never offers an accepted finding again after reanalysis: the marker doesn’t make its type look changed (US5.3, FR-008)', async () => {
    const s = await setup({ mock: true });
    const doc = await s.open(SERVICE_PATH);
    const offered = s.e2e.visible(doc).length;
    expect(offered).toBeGreaterThan(1);
    const [first] = s.e2e.visible(doc);
    await s.e2e.click(doc, first?.line ?? 0);
    for (const id of s.e2e.pendingIds(doc)) {
      s.e2e.accept(doc, id);
    }
    await s.e2e.tick(LONG);
    await flush(50);
    expect(s.e2e.started()).toBe(2);
    // The mock reads the annotated file, finds every type again, and only the others are offered.
    expect(s.e2e.visible(doc)).toHaveLength(offered - 1);
  });

  it('leaves an annotation accepted before card 25, with no marker, as it was (US5.4, FR-009)', async () => {
    const s = await setup({ mock: true });
    const service = s.ws.files.get(SERVICE) ?? '';
    const old = [
      '@TechnicalCredit({',
      "benefit: 'b',",
      "category: 'abstraction',",
      "conditions: 'c',",
      "signals: ['s'],",
      '})',
    ].join('\n');
    const text = service.replace(
      'public class OrderService {',
      `${old}\npublic class OrderService {`,
    );
    const doc = await s.open(SERVICE_PATH, text);
    expect(s.e2e.started()).toBe(1);
    expect(doc.getText()).toBe(text);
    expect(doc.lines().some((l) => LABEL_PATTERN.test(l))).toBe(false);
  });
});
