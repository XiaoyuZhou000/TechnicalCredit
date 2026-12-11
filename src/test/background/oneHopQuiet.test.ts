import * as fs from 'fs';
import * as path from 'path';

import { DEFAULT_QUIET_MS } from '@/background/scheduler/scheduler';
import { buildDependencyContext } from '@/context/dependencyContext/build';
import { DEFAULT_CONTEXT_LIMITS } from '@/context/dependencyContext/limits';
import { selectDependencies } from '@/context/dependencyContext/select';
import type { AnalysisScope } from '@/context/dependencyContext/types';
import { extractSummary } from '@/context/javaParser';
import { flush, startE2E } from '@/test/background/endToEndHarness';
import { initParser } from '@/test/context/parserSetup';
import {
  SERVICE,
  oneHopWorkspace,
  type OneHopWorkspace,
} from '@/test/context/oneHopWorkspace';
import { answer, candidate } from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 20: one-hop context stays core, quiet and metadata-only (constitution I, IV, VI; FR-030,
 * FR-031), checked through the real assembly as the extension wires it.
 */

beforeAll(() => {
  initParser();
});

const ROOT_DIR = path.join(__dirname, '..', '..', '..');

const CORE_FILES = [
  'src/context/dependencyContext/types.ts',
  'src/context/dependencyContext/limits.ts',
  'src/context/dependencyContext/select.ts',
  'src/context/dependencyContext/build.ts',
  'src/context/dependencyContext/render.ts',
  'src/context/dependencyContext/manual.ts',
  'src/context/dependencyContext/fingerprint.ts',
  'src/context/dependencyContext/version.ts',
  'src/context/javaParser/summary.ts',
];

/** Every file `entry` reaches through its imports, `import type` included. */
function importGraph(entry: string): { files: string[]; packages: string[] } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (files.has(file)) {
      continue;
    }
    files.add(file);
    // A type-only import is erased at build time, so it loads nothing at run time
    // (constitution I counts a module as core if Jest's node environment can load it).
    const text = fs
      .readFileSync(path.join(ROOT_DIR, file), 'utf8')
      .replace(/import\s+type\s[^;]*;/g, '');
    for (const [, specifier] of text.matchAll(/(?:from|import)\s+'([^']+)'/g)) {
      if (specifier === undefined) {
        continue;
      }
      const base = specifier.startsWith('@/')
        ? `src/${specifier.slice(2)}`
        : specifier.startsWith('.')
          ? path.posix.join(path.posix.dirname(file), specifier)
          : undefined;
      if (base === undefined) {
        packages.add(specifier);
        continue;
      }
      const found = [`${base}.ts`, `${base}/index.ts`].find((candidate) =>
        fs.existsSync(path.join(ROOT_DIR, candidate)),
      );
      if (found !== undefined) {
        queue.push(found);
      }
    }
  }
  return { files: [...files], packages: [...packages] };
}

/** Log lines with every URI removed, so only what the line itself says is checked. */
function withoutUris(lines: readonly string[]): string {
  return lines.join('\n').replace(/file:\/\/\S+/g, '<uri>');
}

const FORBIDDEN_WORDS = [
  'Order(',
  'lineCount',
  'findOpen',
  'Deprecated',
  'SENTINEL',
  'domain.',
  'java.util',
];

async function contextFor(ws: OneHopWorkspace) {
  const { selection } = selectDependencies(
    { fileUri: SERVICE, contentHash: ws.hash(ws.files.get(SERVICE) ?? '') },
    'oneHopImports',
    ws.source,
    DEFAULT_CONTEXT_LIMITS,
  );
  if (selection === undefined) {
    throw new Error('expected a selection');
  }
  return buildDependencyContext(
    SERVICE,
    selection,
    {
      readText: ws.readText,
      hash: ws.hash,
      summarise: extractSummary,
      limits: DEFAULT_CONTEXT_LIMITS,
      log: () => {},
    },
    new AbortController().signal,
  );
}

describe('one-hop context is quiet (polish)', () => {
  it.each(CORE_FILES)('%s imports no vscode, Claude client or SDK', (file) => {
    const { files, packages } = importGraph(file);
    expect(packages).not.toContain('vscode');
    expect(packages).not.toContain('@anthropic-ai/sdk');
    expect(files).not.toContain('src/utils/claude.ts');
  });

  it('creates no timer while building a context', async () => {
    const ws = await oneHopWorkspace();
    const timeout = jest.spyOn(global, 'setTimeout');
    const interval = jest.spyOn(global, 'setInterval');
    try {
      expect(await contextFor(ws)).toBeDefined();
      expect(timeout).not.toHaveBeenCalled();
      expect(interval).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
      interval.mockRestore();
    }
  });

  it('runs a full one-hop analysis through the assembly, logging metadata only', async () => {
    const ws = await oneHopWorkspace();
    let scope: AnalysisScope = 'oneHopImports';
    const e2e = startE2E({
      script: { abstraction: answer(candidate('abstraction')) },
      context: { index: ws.index, readText: ws.readText, scope: () => scope },
    });
    const doc = e2e.open('app/OrderService.java', ws.files.get(SERVICE));
    await e2e.tick(DEFAULT_QUIET_MS);
    await flush(50);

    const heuristic = e2e.claude.calls.filter((c) => c.kind === 'heuristic');
    expect(heuristic.length).toBeGreaterThan(0);
    expect(
      heuristic.every((c) => c.user.includes('File: domain/Order.java')),
    ).toBe(true);
    // Card 21: stored under its fingerprint, no longer bypassing the cache.
    expect(e2e.logs.some((l) => l.includes('cache bypass'))).toBe(false);
    expect(
      e2e.logs.some((l) =>
        /cache stored \d+ findings .* deps=2 fp [0-9a-f]{8} /.test(l),
      ),
    ).toBe(true);
    expect(
      e2e.logs.some((l) =>
        l.includes(`context ${SERVICE}: selected=2 omitted external=1`),
      ),
    ).toBe(true);
    expect(
      e2e.logs.some((l) => /context \S+: built 2 summaries, \d+ chars/.test(l)),
    ).toBe(true);
    const said = withoutUris(e2e.logs);
    for (const word of FORBIDDEN_WORDS) {
      expect(said).not.toContain(word);
    }

    // The result with context shows under one-hop scope, and not once the scope is current file.
    expect(e2e.visible(doc).length).toBeGreaterThan(0);
    scope = 'currentFile';
    expect(e2e.visible(doc)).toEqual([]);
    e2e.shutdown();
  });
});
