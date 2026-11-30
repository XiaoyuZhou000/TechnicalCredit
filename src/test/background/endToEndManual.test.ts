import { analyseForTC } from '@/analyse';
import { DEFAULT_QUIET_MS } from '@/background/scheduler/scheduler';
import { formatTCComment } from '@/comment/formatComment';
import { fixture, flush, startE2E } from '@/test/background/endToEndHarness';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';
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

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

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
      suggestion?.findings.map((f) => formatTCComment(f.result, '')),
    );
    background.shutdown();
  });

  it('E2E-41 a manual analysis neither reads nor writes the background cache and leaves the scheduler idle', async () => {
    const store = createMemoryCacheStore();
    const reads = jest.spyOn(store, 'get');
    const writes = jest.spyOn(store, 'update');
    const background = startE2E({ cacheStore: store });

    const manual = await runManual();

    expect(manual.controller.previews).toHaveLength(1);
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(background.assembly.scheduler.files()).toEqual([]);
    expect(background.started()).toBe(0);
    background.shutdown();
  });

  it('E2E-42 a manual analysis is never deferred by the live gate or the usage limits', async () => {
    // The background is in real mode with live analysis off and no credential: its gate is shut.
    const background = startE2E({ liveEnabled: false, credential: false });
    expect(background.assembly.live.gate().open).toBe(false);

    const manual = await runManual();

    expect(
      manual.claude.calls.filter((c) => c.kind === 'heuristic'),
    ).toHaveLength(8);
    expect(manual.controller.previews).toHaveLength(1);
    expect(background.assembly.live.status().attempts?.used).toBe(0);
    background.shutdown();
  });
});
