import { sha256Hex } from '@/background/cache/resultCache';
import type { AnalysisScope } from '@/context/dependencyContext/types';
import { flush, startE2E } from '@/test/background/endToEndHarness';
import {
  fileUri,
  makeIndex,
  memoryDisk,
  ROOT,
  snapshot,
} from '@/test/background/memoryWorkspace';
import {
  ORDER,
  SERVICE,
  oneHopWorkspace,
  type OneHopWorkspace,
} from '@/test/context/oneHopWorkspace';
import { initParser } from '@/test/context/parserSetup';
import { answer, candidate, type Behaviour } from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 22 US1 and US3 through the real assembly and card 19 index: a change to an imported file
 * reaches the open file that imports it, and nothing else does (constitution XIII).
 */

beforeAll(() => {
  initParser();
});

const SERVICE_PATH = 'app/OrderService.java';
const ORDER_PATH = 'domain/Order.java';
/** Past A's quiet period and its cooldown, so whatever is pending has started. */
const LONG = 15_000;

/** Card 22's own lines; card 21's `result stale (dependency changed)` is another matter. */
function reported(logs: readonly string[]): boolean {
  return logs.some(
    (l) =>
      /dependency changed \S+: relevant=/.test(l) ||
      l.includes('pending (dependency changed)'),
  );
}

/** A heuristic answer whose benefit names `tag`, so a test can tell results apart. */
function tagged(tag: string): Behaviour {
  return answer(candidate('abstraction', { benefit: `benefit ${tag}` }));
}

async function setup(
  options: { scope?: () => AnalysisScope; ws?: OneHopWorkspace } = {},
) {
  const ws = options.ws ?? (await oneHopWorkspace());
  const script: Record<string, Behaviour> = { abstraction: tagged('first') };
  const e2e = startE2E({
    script,
    context: {
      index: ws.index,
      readText: ws.readText,
      scope: options.scope ?? (() => 'oneHopImports'),
    },
  });
  const doc = e2e.open(SERVICE_PATH, ws.files.get(SERVICE));
  await e2e.tick(LONG);
  await flush(50);
  expect(e2e.started()).toBe(1);
  return { ws, e2e, doc, script };
}

/** Edits B on disk, as a save from another editor or a branch switch would. */
async function editOrderOnDisk(ws: OneHopWorkspace, text: string) {
  ws.files.set(ORDER, text);
  ws.index.fileChanged(ORDER);
  await ws.index.settled();
}

function heuristicPrompts(e2e: ReturnType<typeof startE2E>, from: number) {
  return e2e.claude.calls
    .slice(from)
    .filter((c) => c.kind === 'heuristic')
    .map((c) => c.user);
}

describe('a change to an imported file reaches the open file (US1)', () => {
  it('analyses A once more with B’s new summary and replaces A’s suggestions', async () => {
    const { ws, e2e, doc, script } = await setup();
    expect(JSON.stringify(e2e.visible(doc))).toContain('benefit first');
    const before = e2e.claude.calls.length;
    script.abstraction = tagged('second');
    const edited = (ws.files.get(ORDER) ?? '').replace(
      'public int lineCount()',
      'public int totalQuantity()',
    );
    expect(edited).toContain('totalQuantity');
    await editOrderOnDisk(ws, edited);
    expect(
      e2e.logs.some((l) =>
        l.includes(
          `dependency changed ${ORDER}: relevant=1 scheduled=1 capped=0`,
        ),
      ),
    ).toBe(true);
    await e2e.tick(LONG);
    await flush(50);
    expect(e2e.started()).toBe(2);
    const prompts = heuristicPrompts(e2e, before);
    expect(prompts.length).toBeGreaterThan(0);
    for (const user of prompts) {
      expect(user).toContain(`File: ${ORDER_PATH}`);
      expect(user).toContain('totalQuantity');
    }
    const visible = JSON.stringify(e2e.visible(doc));
    expect(visible).toContain('benefit second');
    expect(visible).not.toContain('benefit first');
    e2e.shutdown();
  });

  it('never analyses, caches or shows suggestions for B itself (US1.5)', async () => {
    const { ws, e2e } = await setup();
    await editOrderOnDisk(
      ws,
      (ws.files.get(ORDER) ?? '').replace('lineCount', 'size'),
    );
    await e2e.tick(LONG);
    await flush(50);
    const files = e2e.assembly.scheduler.files().map((f) => f.fileUri);
    expect(files).toEqual([SERVICE]);
    expect(
      e2e.logs.some((l) => l.includes('cache stored') && l.includes(ORDER)),
    ).toBe(false);
    const orderText = ws.files.get(ORDER) ?? '';
    expect(
      e2e.assembly.suggestions.suggestionsFor({
        fileUri: ORDER,
        contentHash: sha256Hex(orderText),
        detectorVersion: e2e.assembly.detector.version,
        lineCount: orderText.split('\n').length,
      }),
    ).toEqual([]);
    e2e.shutdown();
  });
});

describe('only real changes reach the scheduler (US3)', () => {
  it('ignores B saved unchanged, as Auto Save does (US3.1)', async () => {
    const { ws, e2e } = await setup();
    ws.index.fileChanged(ORDER);
    await ws.index.submit(
      snapshot(ORDER, ws.files.get(ORDER) ?? '', { trigger: 'save' }),
    );
    await ws.index.settled();
    ws.index.fileChanged(ORDER);
    await ws.index.settled();
    await e2e.tick(LONG);
    await flush(50);
    expect(reported(e2e.logs)).toBe(false);
    expect(e2e.started()).toBe(1);
    e2e.shutdown();
  });

  it('ignores an edit to a file A doesn’t import (US3.2)', async () => {
    const unrelated = fileUri('other/Unrelated.java');
    const ws = await oneHopWorkspace({
      [unrelated]: 'package other;\n\npublic class Unrelated {}\n',
    });
    const { e2e } = await setup({ ws });
    ws.files.set(
      unrelated,
      'package other;\n\npublic class Unrelated { int n; }\n',
    );
    ws.index.fileChanged(unrelated);
    await ws.index.settled();
    await e2e.tick(LONG);
    await flush(50);
    expect(reported(e2e.logs)).toBe(false);
    expect(e2e.started()).toBe(1);
    e2e.shutdown();
  });

  it('sends nothing to the scheduler under current-file scope (US3.3)', async () => {
    let scope: AnalysisScope = 'oneHopImports';
    const { ws, e2e } = await setup({ scope: () => scope });
    scope = 'currentFile';
    await editOrderOnDisk(
      ws,
      (ws.files.get(ORDER) ?? '').replace('lineCount', 'size'),
    );
    await e2e.tick(LONG);
    await flush(50);
    expect(reported(e2e.logs)).toBe(false);
    expect(e2e.started()).toBe(1);
    e2e.shutdown();
  });

  it('stops listening once the assembly is disposed', async () => {
    const { ws, e2e } = await setup();
    e2e.shutdown();
    const lines = e2e.logs.length;
    await editOrderOnDisk(
      ws,
      (ws.files.get(ORDER) ?? '').replace('lineCount', 'size'),
    );
    expect(reported(e2e.logs.slice(lines))).toBe(false);
  });

  it('sends no report during the first scan, and still waits for the index (US3.6)', async () => {
    const ws = await oneHopWorkspace();
    // A second index, over the same disk, that hasn't scanned yet: as just after startup.
    const disk = memoryDisk(Object.fromEntries(ws.files));
    const { index } = makeIndex(disk);
    const e2e = startE2E({
      script: { abstraction: tagged('first') },
      context: {
        index,
        readText: (uri) => Promise.resolve(disk.files.get(uri)),
        scope: () => 'oneHopImports',
      },
    });
    index.submit(snapshot(SERVICE, disk.files.get(SERVICE) ?? ''));
    index.submit(snapshot(ORDER, disk.files.get(ORDER) ?? ''));
    await index.settled();
    e2e.open(SERVICE_PATH, disk.files.get(SERVICE));
    await e2e.tick(LONG);
    await flush(50);
    expect(e2e.logs.some((l) => l.includes('waiting for index'))).toBe(true);
    index.submit(
      snapshot(
        ORDER,
        (disk.files.get(ORDER) ?? '').replace('lineCount', 'size'),
      ),
    );
    await index.settled();
    await flush(50);
    expect(reported(e2e.logs)).toBe(false);
    expect(e2e.started()).toBe(0);
    index.folderScanned(ROOT, [...disk.files.keys()], false);
    await index.settled();
    await flush(50);
    expect(e2e.started()).toBe(1);
    expect(reported(e2e.logs)).toBe(false);
    e2e.shutdown();
  });
});
