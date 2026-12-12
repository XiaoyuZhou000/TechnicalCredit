import { buildDependencyContext } from '@/context/dependencyContext/build';
import { DEFAULT_CONTEXT_LIMITS } from '@/context/dependencyContext/limits';
import {
  manualDependencyContext,
  type ManualContextDeps,
} from '@/context/dependencyContext/manual';
import {
  selectDependencies,
  type ImportSource,
} from '@/context/dependencyContext/select';
import type {
  AnalysisScope,
  MftcApplicability,
} from '@/context/dependencyContext/types';
import { extractSummary } from '@/context/javaParser';
import { fileUri } from '@/test/background/memoryWorkspace';
import { initParser } from '@/test/context/parserSetup';
import {
  ORDER,
  REPOSITORY,
  SERVICE,
  oneHopWorkspace,
  type OneHopWorkspace,
} from '@/test/context/oneHopWorkspace';

/** Card 20 US5: the manual command's context, by switch combination (FR-027, FR-028). */

beforeAll(() => {
  initParser();
});

function deps(ws: OneHopWorkspace, calls: string[]): ManualContextDeps {
  const index: ImportSource = {
    entryOf: (uri) => {
      calls.push('entryOf');
      return ws.source.entryOf(uri);
    },
    resolutionOf: (uri) => {
      calls.push('resolutionOf');
      return ws.source.resolutionOf(uri);
    },
    status: () => {
      calls.push('status');
      return ws.source.status();
    },
  };
  return {
    index,
    readText: ws.readText,
    hash: ws.hash,
    summarise: extractSummary,
    limits: DEFAULT_CONTEXT_LIMITS,
    log: () => {},
  };
}

function target(ws: OneHopWorkspace) {
  return { fileUri: SERVICE, content: ws.files.get(SERVICE) ?? '' };
}

describe('manual analysis context (US5)', () => {
  it.each<[AnalysisScope, MftcApplicability]>([
    ['currentFile', 'backgroundOnly'],
    ['currentFile', 'backgroundAndManual'],
    ['oneHopImports', 'backgroundOnly'],
  ])(
    'reads nothing and adds nothing under %s with %s',
    async (scope, applicability) => {
      const ws = await oneHopWorkspace();
      const calls: string[] = [];
      expect(
        await manualDependencyContext(
          target(ws),
          { scope, applicability },
          deps(ws, calls),
        ),
      ).toEqual({ mode: 'single-file' });
      expect(calls).toEqual([]);
      expect(ws.readCount(ORDER) + ws.readCount(REPOSITORY)).toBe(0);
    },
  );

  it('adds the same context the background would, under one-hop scope with both', async () => {
    const ws = await oneHopWorkspace();
    const manual = await manualDependencyContext(
      target(ws),
      { scope: 'oneHopImports', applicability: 'backgroundAndManual' },
      deps(ws, []),
    );
    const { selection } = selectDependencies(
      { fileUri: SERVICE, contentHash: ws.hash(target(ws).content) },
      'oneHopImports',
      ws.source,
      DEFAULT_CONTEXT_LIMITS,
    );
    if (selection === undefined) {
      throw new Error('expected a selection');
    }
    const background = await buildDependencyContext(
      SERVICE,
      selection,
      deps(ws, []),
      new AbortController().signal,
    );
    expect(manual).toEqual({ dependencies: background, mode: 'multi-file' });
    expect(manual.dependencies?.summaries.map((s) => s.uri)).toEqual([
      ORDER,
      REPOSITORY,
    ]);
  });

  it('keeps each switch’s effect when the other changes (US5.3)', async () => {
    const ws = await oneHopWorkspace();
    const run = (scope: AnalysisScope, applicability: MftcApplicability) =>
      manualDependencyContext(
        target(ws),
        { scope, applicability },
        deps(ws, []),
      );
    // Applicability alone never adds context; scope alone never reaches the manual path.
    expect(await run('currentFile', 'backgroundAndManual')).toEqual({
      mode: 'single-file',
    });
    expect(await run('oneHopImports', 'backgroundOnly')).toEqual({
      mode: 'single-file',
    });
    expect(
      (await run('oneHopImports', 'backgroundAndManual')).dependencies,
    ).toBeDefined();
  });
});

describe('the mode the manual comments record (card 25 US4)', () => {
  const BOTH = {
    scope: 'oneHopImports',
    applicability: 'backgroundAndManual',
  } as const;

  /** A file whose only import is `importLine`, indexed as an open file. */
  async function only(importLine: string) {
    const uri = fileUri('app/Only.java');
    const content = `package app;\n\n${importLine}\n\npublic class Only {}\n`;
    const ws = await oneHopWorkspace({ [uri]: content });
    await ws.open(uri, content);
    return { ws, target: { fileUri: uri, content } };
  }

  it('is single-file (no usable imports) when no import resolves to a workspace file', async () => {
    const { ws, target: t } = await only('import java.util.List;');
    expect(await manualDependencyContext(t, BOTH, deps(ws, []))).toEqual({
      mode: 'single-file-no-imports',
    });
  });

  it('is single-file (no usable imports) when every selected file has syntax errors', async () => {
    const { ws, target: t } = await only('import broken.Broken;');
    expect(await manualDependencyContext(t, BOTH, deps(ws, []))).toEqual({
      mode: 'single-file-no-imports',
    });
  });

  it('is multi-file when a context was kept', async () => {
    const ws = await oneHopWorkspace();
    const manual = await manualDependencyContext(
      target(ws),
      BOTH,
      deps(ws, []),
    );
    expect(manual.mode).toBe('multi-file');
    expect(manual.dependencies).toBeDefined();
  });
});
