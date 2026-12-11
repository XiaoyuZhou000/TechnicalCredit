import * as path from 'path';

import { analyseForTC, type ManualDependencies } from '@/analyse';
import { DEFAULT_CONTEXT_LIMITS } from '@/context/dependencyContext/limits';
import { manualDependencyContext } from '@/context/dependencyContext/manual';
import type {
  AnalysisScope,
  MftcApplicability,
} from '@/context/dependencyContext/types';
import { extractSummary, setExtensionPath } from '@/context/javaParser';
import { fileUri } from '@/test/background/memoryWorkspace';
import { initParser } from '@/test/context/parserSetup';
import {
  oneHopWorkspace,
  type OneHopWorkspace,
} from '@/test/context/oneHopWorkspace';

import { answer, candidate, createFakeClaude, type Script } from './fakeClaude';
import * as fake from './vscodeFake';

jest.mock(
  'vscode',
  () => jest.requireActual<typeof fake>('./vscodeFake').vscodeModule,
  { virtual: true },
);

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 25 US4 (FR-004, FR-012): "Analyse for TC" inserts the marker for its own mode, worked out
 * from the context it sent, and what it sends is unchanged. The real manual context over the
 * one-hop fixtures in a card 19 index, with a fake Claude client.
 */

setExtensionPath(path.resolve(__dirname, '../../..'));

beforeAll(() => {
  initParser();
});

const SCRIPT: Script = {
  modularity: answer(candidate('modularity')),
  abstraction: answer(candidate('abstraction')),
};

const SERVICE_PATH = 'app/OrderService.java';
const PLAIN_PATH = 'app/Plain.java';
const PLAIN_TEXT =
  'package app;\n\nimport java.util.List;\n\npublic class Plain {\n  List<String> names;\n}\n';
const BROKEN_PATH = 'app/UsesBroken.java';
const BROKEN_TEXT =
  'package app;\n\nimport broken.Broken;\n\npublic class UsesBroken {\n  Broken broken;\n}\n';

/** The manual provider, as the composition root binds it, reading the switches at each run. */
function provider(
  ws: OneHopWorkspace,
  settings: () => {
    scope: AnalysisScope;
    applicability: MftcApplicability;
  },
): ManualDependencies {
  return (uri, content) =>
    manualDependencyContext({ fileUri: uri, content }, settings(), {
      index: ws.index,
      readText: ws.readText,
      hash: ws.hash,
      summarise: extractSummary,
      limits: DEFAULT_CONTEXT_LIMITS,
      log: () => {},
    });
}

async function workspace(): Promise<OneHopWorkspace> {
  const ws = await oneHopWorkspace({
    [fileUri(PLAIN_PATH)]: PLAIN_TEXT,
    [fileUri(BROKEN_PATH)]: BROKEN_TEXT,
  });
  for (const [relative, text] of [
    [PLAIN_PATH, PLAIN_TEXT],
    [BROKEN_PATH, BROKEN_TEXT],
  ] as const) {
    await ws.open(fileUri(relative), text);
  }
  return ws;
}

/** Runs the command with the cursor on the file's public class, and returns what it did. */
async function run(
  ws: OneHopWorkspace,
  relative: string,
  dependenciesFor?: ManualDependencies,
) {
  const text = ws.files.get(fileUri(relative)) ?? '';
  const line = text.split('\n').findIndex((l) => l.startsWith('public class'));
  // The fake editor's URI is `file://` + its file name, which is the index's URI for the file.
  const fileName = fileUri(relative).replace(/^file:\/\//, '');
  fake.resetVscodeFake();
  fake.state.activeTextEditor = fake.fakeEditor(text, line, 8, fileName);
  const claude = createFakeClaude(SCRIPT);
  const controller = fake.fakeController();
  await analyseForTC(controller, claude.client, dependenciesFor);
  const comments = controller.previews.flatMap((p) => p.texts);
  return {
    comments,
    users: claude.calls
      .filter((c) => c.kind === 'heuristic')
      .map((c) => c.user),
  };
}

function expectMode(comments: readonly string[], label: string): void {
  expect(comments.length).toBeGreaterThan(0);
  for (const comment of comments) {
    const lines = comment.split('\n');
    expect(lines.filter((l) => /^\s*mode: '/.test(l))).toHaveLength(1);
    expect(lines.at(-2)?.trim()).toBe(`mode: '${label}',`);
  }
}

describe('the manual command records its own mode (US4)', () => {
  it('is single-file by default, with a detector input byte-identical to no provider at all (US4.1, FR-012)', async () => {
    const ws = await workspace();
    const before = await run(ws, SERVICE_PATH);
    const now = await run(
      ws,
      SERVICE_PATH,
      provider(ws, () => ({
        scope: 'oneHopImports',
        applicability: 'backgroundOnly',
      })),
    );
    expectMode(before.comments, 'single-file');
    expectMode(now.comments, 'single-file');
    expect(now.users).toEqual(before.users);
    expect(now.comments).toEqual(before.comments);
  });

  it('is multi-file when one-hop applies to manual analysis and an import was summarised (US4.2)', async () => {
    const ws = await workspace();
    const { comments, users } = await run(
      ws,
      SERVICE_PATH,
      provider(ws, () => ({
        scope: 'oneHopImports',
        applicability: 'backgroundAndManual',
      })),
    );
    expectMode(comments, 'multi-file');
    // The context went into the input, as card 20 has it.
    expect(users[0]).toContain('domain/Order.java');
  });

  it.each([
    ['no import resolves to a workspace file', PLAIN_PATH],
    ['every selected file has syntax errors', BROKEN_PATH],
  ])(
    'is single-file (no usable imports) when %s (US4.3)',
    async (_, relative) => {
      const ws = await workspace();
      const plain = await run(ws, relative);
      const { comments, users } = await run(
        ws,
        relative,
        provider(ws, () => ({
          scope: 'oneHopImports',
          applicability: 'backgroundAndManual',
        })),
      );
      expectMode(comments, 'single-file (no usable imports)');
      // Nothing was summarised, so the input is the single-file one.
      expect(users).toEqual(plain.users);
    },
  );

  it('keeps the analysed mode when the applicability changes before Accept (US2.4)', async () => {
    const ws = await workspace();
    let applicability: MftcApplicability = 'backgroundAndManual';
    const { comments } = await run(
      ws,
      SERVICE_PATH,
      provider(ws, () => ({ scope: 'oneHopImports', applicability })),
    );
    // The preview's text is fixed when it is inserted; a later switch can't reach it.
    applicability = 'backgroundOnly';
    expectMode(comments, 'multi-file');
  });
});
