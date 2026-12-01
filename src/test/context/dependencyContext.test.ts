import { buildDependencyContext } from '@/context/dependencyContext/build';
import {
  DEFAULT_CONTEXT_LIMITS,
  contextLimits,
  type ContextLimits,
} from '@/context/dependencyContext/limits';
import { selectDependencies } from '@/context/dependencyContext/select';
import type { ContextSelection } from '@/context/dependencyContext/types';
import { extractSummary } from '@/context/javaParser';
import { initParser } from '@/test/context/parserSetup';
import {
  ORDER,
  REPOSITORY,
  SERVICE,
  oneHopWorkspace,
  type OneHopWorkspace,
} from '@/test/context/oneHopWorkspace';

/** Card 20: the limits and building the context (FR-009 to FR-016, clarifications Q3–Q5). */

beforeAll(() => {
  initParser();
});

function select(
  ws: OneHopWorkspace,
  limits: ContextLimits = DEFAULT_CONTEXT_LIMITS,
): ContextSelection {
  const { selection } = selectDependencies(
    { fileUri: SERVICE, contentHash: ws.hash(ws.files.get(SERVICE) ?? '') },
    'oneHopImports',
    ws.source,
    limits,
  );
  if (selection === undefined) {
    throw new Error('expected a selection');
  }
  return selection;
}

function build(
  ws: OneHopWorkspace,
  selection: ContextSelection,
  {
    limits = DEFAULT_CONTEXT_LIMITS,
    signal = new AbortController().signal,
    log = () => {},
  }: {
    readonly limits?: ContextLimits;
    readonly signal?: AbortSignal;
    readonly log?: (line: string) => void;
  } = {},
) {
  return buildDependencyContext(
    SERVICE,
    selection,
    {
      readText: ws.readText,
      hash: ws.hash,
      summarise: extractSummary,
      limits,
      log,
    },
    signal,
  );
}

describe('limits', () => {
  it('pins the agreed defaults (clarification Q3)', () => {
    expect(DEFAULT_CONTEXT_LIMITS).toEqual({
      maxFiles: 8,
      maxSummaryChars: 1500,
      maxTotalChars: 6000,
    });
    expect(contextLimits()).toEqual(DEFAULT_CONTEXT_LIMITS);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects %p as a limit',
    (value) => {
      expect(() => contextLimits({ maxFiles: value })).toThrow(RangeError);
      expect(() => contextLimits({ maxSummaryChars: value })).toThrow(
        RangeError,
      );
      expect(() => contextLimits({ maxTotalChars: value })).toThrow(RangeError);
    },
  );

  it('rejects a per-summary limit above the total', () => {
    expect(() =>
      contextLimits({ maxSummaryChars: 7000, maxTotalChars: 6000 }),
    ).toThrow(/maxSummaryChars/);
  });
});

describe('build (US1)', () => {
  it('summarises each dependency in candidate order, with paths relative to its folder', async () => {
    const ws = await oneHopWorkspace();
    const context = await build(ws, select(ws));
    expect(context?.summaries.map((s) => [s.uri, s.path])).toEqual([
      [ORDER, 'domain/Order.java'],
      [REPOSITORY, 'domain/OrderRepository.java'],
    ]);
    expect(context?.summaries[0]?.lines).toEqual([
      'package domain;',
      '@Deprecated public class Order',
      '  public Order(String id);',
      '  public int lineCount();',
    ]);
    expect(context?.summaries[0]?.contentHash).toBe(
      ws.index.entryOf(ORDER)?.contentHash,
    );
  });

  it('counts its size as the summaries’ total', async () => {
    const ws = await oneHopWorkspace();
    const context = await build(ws, select(ws));
    const total = (context?.summaries ?? [])
      .map((s) => s.lines.join('\n').length)
      .reduce((a, b) => a + b, 0);
    expect(context?.chars).toBe(total);
  });

  it('gives the same context for the same selection and texts', async () => {
    const ws = await oneHopWorkspace();
    const selection = select(ws);
    expect(await build(ws, selection)).toEqual(await build(ws, selection));
  });

  it('summarises an open dependency from its unsaved text', async () => {
    const ws = await oneHopWorkspace();
    const unsaved = (ws.files.get(ORDER) ?? '').replace(
      'public int lineCount()',
      'public int lineTotal()',
    );
    await ws.open(ORDER, unsaved);
    const context = await build(ws, select(ws));
    expect(context?.summaries[0]?.lines).toContain('  public int lineTotal();');
    expect(context?.summaries[0]?.contentHash).toBe(ws.hash(unsaved));
  });

  it('reads nothing and returns undefined when aborted before it starts', async () => {
    const ws = await oneHopWorkspace();
    const controller = new AbortController();
    controller.abort();
    expect(
      await build(ws, select(ws), { signal: controller.signal }),
    ).toBeUndefined();
    expect(ws.readCount(ORDER)).toBe(0);
  });

  it('stops reading once aborted part-way', async () => {
    const ws = await oneHopWorkspace();
    const controller = new AbortController();
    const readText = ws.readText;
    const context = await buildDependencyContext(
      SERVICE,
      select(ws),
      {
        readText: async (uri) => {
          const text = await readText(uri);
          controller.abort();
          return text;
        },
        hash: ws.hash,
        summarise: extractSummary,
        limits: DEFAULT_CONTEXT_LIMITS,
        log: () => {},
      },
      controller.signal,
    );
    expect(context).toBeUndefined();
    expect(ws.readCount(REPOSITORY)).toBe(0);
  });
});
