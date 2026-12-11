import { performance } from 'perf_hooks';

import {
  buildDependencyContext,
  identityOf,
  promptContext,
} from '@/context/dependencyContext/build';
import {
  DEFAULT_CONTEXT_LIMITS,
  contextLimits,
  type ContextLimits,
} from '@/context/dependencyContext/limits';
import { selectDependencies } from '@/context/dependencyContext/select';
import type {
  ContextSelection,
  DependencyContext,
} from '@/context/dependencyContext/types';
import { extractSummary } from '@/context/javaParser';
import { fileUri } from '@/test/background/memoryWorkspace';
import { initParser } from '@/test/context/parserSetup';
import {
  BROKEN,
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

/** A workspace where `only/Target.java` is open with the given imports. */
async function targetWith(
  imports: readonly string[],
  extra: Record<string, string> = {},
) {
  const A = fileUri('only/Target.java');
  const text = `package only;\n\n${imports.map((i) => `import ${i};`).join('\n')}\n\npublic class Target {}\n`;
  const ws = await oneHopWorkspace(extra);
  await ws.open(A, text);
  const selectFor = (limits: ContextLimits = DEFAULT_CONTEXT_LIMITS) => {
    const { selection } = selectDependencies(
      { fileUri: A, contentHash: ws.hash(text) },
      'oneHopImports',
      ws.source,
      limits,
    );
    if (selection === undefined) {
      throw new Error('expected a selection');
    }
    return selection;
  };
  const buildFor = (
    selection: ContextSelection,
    limits: ContextLimits = DEFAULT_CONTEXT_LIMITS,
  ) =>
    buildDependencyContext(
      A,
      selection,
      {
        readText: ws.readText,
        hash: ws.hash,
        summarise: extractSummary,
        limits,
        log: () => {},
      },
      new AbortController().signal,
    );
  return { ws, selectFor, buildFor };
}

function withinLimits(
  context: DependencyContext | undefined,
  limits: ContextLimits,
): void {
  if (context === undefined) {
    return;
  }
  expect(context.summaries.length).toBeLessThanOrEqual(limits.maxFiles);
  for (const summary of context.summaries) {
    expect(summary.lines.join('\n').length).toBeLessThanOrEqual(
      limits.maxSummaryChars,
    );
  }
  expect(context.chars).toBeLessThanOrEqual(limits.maxTotalChars);
}

const ORDER_LINES = [
  'package domain;',
  '@Deprecated public class Order',
  '  public Order(String id);',
  '  public int lineCount();',
];

describe('bounds and omissions (US3)', () => {
  it('cuts a long summary at whole lines and says how many it dropped', async () => {
    const ws = await oneHopWorkspace();
    const limits = contextLimits({ maxSummaryChars: 60 });
    const context = await build(ws, select(ws), { limits });
    const order = context?.summaries[0];
    const dropped = order?.droppedMembers ?? 0;
    expect(dropped).toBeGreaterThan(0);
    expect(order?.lines.join('\n').length).toBeLessThanOrEqual(60);
    expect(order?.lines.at(-1)).toBe(`  // … ${dropped} more members omitted`);
    expect(order?.lines.slice(0, -1)).toEqual(
      ORDER_LINES.slice(0, ORDER_LINES.length - dropped),
    );
    expect(context?.partial).toBe(true);
    withinLimits(context, limits);
  });

  it('skips a summary that doesn’t fit the budget and keeps later ones that do (clarification Q3)', async () => {
    const members = Array.from(
      { length: 20 },
      (_, i) => `  public int member${i}() { return ${i}; }`,
    ).join('\n');
    const { selectFor, buildFor } = await targetWith(
      ['small.One', 'big.Big', 'small.Two'],
      {
        [fileUri('small/One.java')]: 'package small;\npublic class One {}\n',
        [fileUri('big/Big.java')]:
          `package big;\npublic class Big {\n${members}\n}\n`,
        [fileUri('small/Two.java')]: 'package small;\npublic class Two {}\n',
      },
    );
    const roomy = await buildFor(selectFor());
    const sizes = (roomy?.summaries ?? []).map(
      (s) => s.lines.join('\n').length,
    );
    expect(sizes).toHaveLength(3);
    const [one = 0, , two = 0] = sizes;
    const limits = contextLimits({
      maxSummaryChars: one + two,
      maxTotalChars: one + two,
    });
    const tight = await buildFor(selectFor(limits), limits);
    expect(tight?.summaries.map((s) => s.path)).toEqual([
      'small/One.java',
      'small/Two.java',
    ]);
    expect(tight?.omitted).toEqual({ budget: 1 });
    expect(tight?.partial).toBe(true);
    withinLimits(tight, limits);
  });

  it('omits an unreadable dependency as unavailable', async () => {
    const ws = await oneHopWorkspace();
    ws.makeUnreadable(ORDER);
    const context = await build(ws, select(ws));
    expect(context?.summaries.map((s) => s.uri)).toEqual([REPOSITORY]);
    expect(context?.omitted).toMatchObject({ unavailable: 1 });
    expect(context?.unreadable).toBe(1);
  });

  it('omits a dependency with syntax errors (clarification Q5)', async () => {
    const { ws, selectFor, buildFor } = await targetWith([
      'broken.Broken',
      'domain.Order',
    ]);
    const context = await buildFor(selectFor());
    expect(context?.summaries.map((s) => s.uri)).toEqual([ORDER]);
    expect(context?.omitted).toEqual({ 'syntax-errors': 1 });
    expect(ws.readCount(BROKEN)).toBe(1);
  });

  it('summarises a dependency that changed since selection from the text read (card 21, Q5)', async () => {
    const ws = await oneHopWorkspace();
    const selection = select(ws);
    const edited = `${ws.files.get(ORDER) ?? ''}\n// edited`;
    ws.setOpenText(ORDER, edited);
    const context = await build(ws, selection);
    expect(context?.summaries.map((s) => s.uri)).toEqual([ORDER, REPOSITORY]);
    expect(context?.summaries[0]?.contentHash).toBe(ws.hash(edited));
    expect(context?.changed).toBe(1);
    expect(context?.omitted).toEqual({ external: 1 });
    if (context === undefined) {
      throw new Error('expected a context');
    }
    expect(identityOf(context).read).toEqual([
      { uri: ORDER, contentHash: ws.hash(edited) },
      {
        uri: REPOSITORY,
        contentHash: ws.index.entryOf(REPOSITORY)?.contentHash,
      },
    ]);
    expect(identityOf(context).changed).toBe(1);
  });

  it('is whole when nothing was left out and the index was complete', async () => {
    const { ws, selectFor, buildFor } = await targetWith(['domain.Order']);
    expect(ws.index.status().complete).toBe(true);
    const context = await buildFor(selectFor());
    expect(context?.omitted).toEqual({});
    expect(context?.partial).toBe(false);
  });

  it('is partial when the index was incomplete', async () => {
    const ws = await oneHopWorkspace();
    const selection = { ...select(ws), omitted: {}, indexIncomplete: true };
    expect((await build(ws, selection))?.partial).toBe(true);
  });

  it('records what it read even when every dependency was left out (card 21)', async () => {
    const ws = await oneHopWorkspace();
    ws.makeUnreadable(ORDER);
    ws.makeUnreadable(REPOSITORY);
    const context = await build(ws, select(ws));
    expect(context?.summaries).toEqual([]);
    expect(context?.unreadable).toBe(2);
    expect(context?.read).toEqual([
      { uri: ORDER, contentHash: null },
      { uri: REPOSITORY, contentHash: null },
    ]);
    // With nothing summarised, the prompt carries no context (FR-018).
    expect(promptContext(context)).toBeUndefined();
  });

  it('stays within every limit (SC-002)', async () => {
    const ws = await oneHopWorkspace();
    for (const limits of [
      DEFAULT_CONTEXT_LIMITS,
      contextLimits({ maxFiles: 1 }),
      contextLimits({ maxSummaryChars: 40, maxTotalChars: 80 }),
    ]) {
      withinLimits(await build(ws, select(ws, limits), { limits }), limits);
    }
  });

  it('logs counts and sizes only', async () => {
    const ws = await oneHopWorkspace();
    const lines: string[] = [];
    const context = await build(ws, select(ws), {
      log: (line) => lines.push(line),
    });
    expect(lines).toEqual([
      `context ${SERVICE}: built 2 summaries, ${context?.chars ?? 0} chars, omitted external=1`,
    ]);
    expect(lines[0]).toMatch(
      /^context \S+: built \d+ summaries, \d+ chars(, omitted( [a-z-]+=\d+)+)?$/,
    );
    for (const word of ['Order', 'lineCount', 'SENTINEL', 'Deprecated']) {
      expect((lines[0] ?? '').replace(SERVICE, '')).not.toContain(word);
    }
  });
});

describe('scale (SC-007)', () => {
  it('builds the context for 8 realistic dependencies in under 100 ms', async () => {
    const extra: Record<string, string> = {};
    const imports: string[] = [];
    for (let i = 0; i < 8; i++) {
      const methods = Array.from(
        { length: 12 },
        (_, m) =>
          `  /** Does step ${m}. */\n  public java.util.List<String> step${m}(String input, int count) throws Exception {\n    String local = input + count;\n    return java.util.List.of(local);\n  }`,
      ).join('\n\n');
      extra[fileUri(`svc/S${i}.java`)] =
        `package svc;\n\nimport java.util.List;\n\npublic class S${i} implements Runnable {\n  private final String name = "s${i}";\n  public static final int LIMIT = ${i};\n\n${methods}\n\n  @Override\n  public void run() {}\n}\n`;
      imports.push(`svc.S${i}`);
    }
    const { selectFor, buildFor } = await targetWith(imports, extra);
    const selection = selectFor();
    expect(selection.candidates).toHaveLength(8);
    await buildFor(selection); // warm-up: the parser's first use loads its grammar
    const started = performance.now();
    const context = await buildFor(selection);
    const elapsed = performance.now() - started;
    expect(context?.summaries.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(100);
  });
});
