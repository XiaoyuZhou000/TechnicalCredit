import * as fs from 'fs';
import * as path from 'path';

import { analyseForTC } from '@/analyse';
import { DEFAULT_QUIET_MS } from '@/background/scheduler/scheduler';
import { formatTCComment } from '@/comment/formatComment';
import { fixture, flush, startE2E } from '@/test/background/endToEndHarness';
import { initParser } from '@/test/context/parserSetup';
import {
  answer,
  candidate,
  createFakeClaude,
  type Script,
} from '@/test/detection/fakeClaude';
import * as fake from '@/test/detection/vscodeFake';

jest.mock(
  'vscode',
  () =>
    jest.requireActual<typeof fake>('@/test/detection/vscodeFake').vscodeModule,
  { virtual: true },
);

/**
 * Card 18 (BA-18) US5: the manual "Analyse for TC" command beside the background workflow. Both
 * reach the shared detection service (card 13); the manual command never touches the background
 * cache, scheduler or live gate. The existing manual regression tests stay in
 * `src/test/detection/manualAnalyse.test.ts` and `backgroundParity.test.ts`.
 */

const SCRIPT: Script = { abstraction: answer(candidate('abstraction')) };
const FILE = '/w/MultiType.java';
const SOURCE = fixture('MultiType.java');
/** `public class OrderService`: its line, and the column of its name. */
const SERVICE_LINE = SOURCE.split('\n').findIndex((l) =>
  l.startsWith('public class OrderService'),
);
const SERVICE_COLUMN = 'public class '.length;

beforeAll(() => {
  initParser();
});

async function runManual(script: Script = SCRIPT) {
  fake.resetVscodeFake();
  fake.state.activeTextEditor = fake.fakeEditor(
    SOURCE,
    SERVICE_LINE,
    SERVICE_COLUMN,
    FILE,
  );
  const claude = createFakeClaude(script);
  const controller = fake.fakeController();
  await analyseForTC(controller, claude.client);
  return { claude, controller };
}

describe('end to end: the manual path is unchanged (card 18 US5)', () => {
  it('E2E-40 manual and background analyses of the same type reach the same detection core and the same findings', async () => {
    const manual = await runManual();

    const background = startE2E({ script: SCRIPT });
    const doc = background.open('MultiType.java', SOURCE);
    await background.tick(DEFAULT_QUIET_MS);
    await flush(50);

    // The same eight heuristic calls, with the same prompts, for OrderService.
    const manualCalls = manual.claude.calls.filter(
      (c) => c.kind === 'heuristic',
    );
    const backgroundCalls = background.claude.calls.filter(
      (c) =>
        c.kind === 'heuristic' && c.user.includes('public class OrderService'),
    );
    expect(manualCalls).toHaveLength(8);
    const prompts = (calls: typeof manualCalls) =>
      calls.map((c) => [c.category, c.system, c.user]).sort();
    expect(prompts(backgroundCalls)).toEqual(prompts(manualCalls));

    // The same finding: the manual preview is exactly what the background hint would preview.
    const suggestion = background
      .visible(doc)
      .find((s) => s.line === SERVICE_LINE);
    expect(suggestion?.findings.map((f) => f.result.category)).toEqual([
      'abstraction',
    ]);
    const [preview] = manual.controller.previews;
    expect(preview.texts).toEqual(
      suggestion?.findings.map((f) =>
        formatTCComment(f.result, '', 'single-file'),
      ),
    );
    background.shutdown();
  });

  // The manual command is handed no background object at run time (E2E-42 proves its binding),
  // so it could reach the cache, scheduler or live gate only by importing them. This walks what
  // it imports, so adding such an import fails the test.
  it('E2E-41 the manual command imports no background cache, scheduler, live gate or suggestion code', () => {
    const graph = importGraph('src/analyse.ts');
    // The walk works: it reaches the shared detection core (card 13).
    expect(graph).toContain('src/detection/detectTechnicalCredit.ts');
    expect(graph.filter((file) => file.startsWith('src/background/'))).toEqual([
      'src/background/detector/detector.ts',
    ]);
    expect(graph).not.toContain('src/utils/claude.ts');
  });
});

/** Every `src/` file `entry` imports, directly or not, by `@/` alias or relative path. */
function importGraph(entry: string): string[] {
  const root = path.join(__dirname, '..', '..', '..');
  const seen = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const [, specifier] of text.matchAll(/(?:from|import)\s+'([^']+)'/g)) {
      const base = specifier.startsWith('@/')
        ? `src/${specifier.slice(2)}`
        : specifier.startsWith('.')
          ? path.posix.join(path.posix.dirname(file), specifier)
          : undefined;
      if (base === undefined) {
        continue; // a package, such as `vscode` or `web-tree-sitter`
      }
      const found = [`${base}.ts`, `${base}/index.ts`].find((candidate) =>
        fs.existsSync(path.join(root, candidate)),
      );
      if (found !== undefined) {
        queue.push(found);
      }
    }
  }
  return [...seen].sort();
}
