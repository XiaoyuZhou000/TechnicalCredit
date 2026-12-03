import type { AnalysisScope } from '@/context/dependencyContext/types';
import { flush, startE2E, W } from '@/test/background/endToEndHarness';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { fileUri } from '@/test/background/memoryWorkspace';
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
 * Card 23 through the real assembly and card 19 index: A's one-hop hints follow every input they
 * were computed from, and hiding them never touches the engineer's text (constitution XIV).
 */

beforeAll(() => {
  initParser();
});

const SERVICE_PATH = 'app/OrderService.java';
/** Past A's quiet period and its cooldown, so whatever is pending has started. */
const LONG = 15_000;

function tagged(tag: string): Behaviour {
  return answer(candidate('abstraction', { benefit: `benefit ${tag}` }));
}

async function setup(options: { scope?: () => AnalysisScope } = {}) {
  // The index shares the fake clock, so a change to B starts A's quiet period now.
  const clock = createFakeTimers();
  const ws = await oneHopWorkspace({}, { now: () => clock.now() });
  const script: Record<string, Behaviour> = { abstraction: tagged('first') };
  const e2e = startE2E({
    clock,
    script,
    context: {
      index: ws.index,
      readText: ws.readText,
      scope: options.scope ?? (() => 'oneHopImports'),
    },
  });
  let changes = 0;
  e2e.assembly.suggestions.onChange(() => changes++);
  const doc = e2e.open(SERVICE_PATH, ws.files.get(SERVICE));
  await e2e.tick(LONG);
  await flush(50);
  expect(e2e.started()).toBe(1);
  expect(JSON.stringify(e2e.visible(doc))).toContain('benefit first');
  return { ws, e2e, doc, script, changes: () => changes };
}

/** Edits B on disk, as a save from another editor or a branch switch would. */
async function editOrderOnDisk(ws: OneHopWorkspace, text: string) {
  ws.files.set(ORDER, text);
  ws.index.fileChanged(ORDER);
  await ws.index.settled();
}

function renamed(ws: OneHopWorkspace): string {
  return (ws.files.get(ORDER) ?? '').replace(
    'public int lineCount()',
    'public int totalQuantity()',
  );
}

describe('old findings leave A when an import changes (US1, through the index)', () => {
  it('hides A’s hints the moment B changes on disk, before A is decided (US1.1)', async () => {
    const { ws, e2e, doc, changes } = await setup();
    const heard = changes();
    await editOrderOnDisk(ws, renamed(ws));
    expect(e2e.visible(doc)).toEqual([]);
    expect(changes()).toBeGreaterThan(heard);
    // Not decided yet: A's new work still waits out its quiet period.
    const state = e2e.assembly.scheduler.fileState(W, SERVICE);
    expect(state?.pending).toBeDefined();
    expect(state?.active).toBeUndefined();
    expect(e2e.started()).toBe(1);
    e2e.shutdown();
  });

  it('shows them again when B returns, with no new analysis (US1.3)', async () => {
    const { ws, e2e, doc } = await setup();
    const original = ws.files.get(ORDER) ?? '';
    await editOrderOnDisk(ws, renamed(ws));
    expect(e2e.visible(doc)).toEqual([]);
    await editOrderOnDisk(ws, original);
    expect(JSON.stringify(e2e.visible(doc))).toContain('benefit first');
    await e2e.tick(LONG);
    await flush(50);
    expect(e2e.started()).toBe(1);
    expect(JSON.stringify(e2e.visible(doc))).toContain('benefit first');
    e2e.shutdown();
  });

  it('hides them when B is deleted (US1.6)', async () => {
    const { ws, e2e, doc } = await setup();
    ws.files.delete(ORDER);
    ws.index.removed(ORDER);
    await ws.index.settled();
    expect(e2e.visible(doc)).toEqual([]);
    e2e.shutdown();
  });
});

const IMPORTERS = [1, 2, 3, 4, 5].map((n) => ({
  path: `app/S${n}.java`,
  text: `package app;\n\nimport domain.Order;\n\npublic class S${n} {\n  int count(Order order) {\n    return order.lineCount();\n  }\n}\n`,
}));

describe('every importer hides at once, past the fan-out bound too (US1.4)', () => {
  it('hides all 6 open importers’ hints when their common B changes', async () => {
    const ws = await oneHopWorkspace(
      Object.fromEntries(IMPORTERS.map((f) => [fileUri(f.path), f.text])),
    );
    for (const f of IMPORTERS) {
      await ws.open(fileUri(f.path), f.text);
    }
    const e2e = startE2E({
      script: { abstraction: tagged('first') },
      context: {
        index: ws.index,
        readText: ws.readText,
        scope: () => 'oneHopImports',
      },
    });
    const docs = [
      e2e.open(SERVICE_PATH, ws.files.get(SERVICE)),
      ...IMPORTERS.map((f) => e2e.open(f.path, f.text)),
    ];
    for (let round = 0; round < 4; round++) {
      await e2e.tick(LONG);
      await flush(50);
    }
    expect(e2e.started()).toBe(6);
    for (const doc of docs) {
      expect(e2e.visible(doc).length).toBeGreaterThan(0);
    }
    await editOrderOnDisk(ws, renamed(ws));
    expect(
      e2e.logs.some((l) =>
        l.includes(
          `dependency changed ${ORDER}: relevant=6 scheduled=4 capped=2`,
        ),
      ),
    ).toBe(true);
    for (const doc of docs) {
      expect(e2e.visible(doc)).toEqual([]);
    }
    e2e.shutdown();
  });
});
