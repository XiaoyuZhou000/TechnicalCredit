import { sha256Hex } from '@/background/cache/resultCache';
import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_QUIET_MS,
} from '@/background/scheduler/scheduler';
import { DEFAULT_CONTEXT_LIMITS } from '@/context/dependencyContext/limits';
import { manualDependencyContext } from '@/context/dependencyContext/manual';
import type { MftcApplicability } from '@/context/dependencyContext/types';
import { extractSummary } from '@/context/javaParser';
import { createDependencySection } from '@/prompts/userPrompts';
import {
  flush,
  restartOneHop,
  startE2E,
  startOneHopE2E,
  W,
  type E2EDoc,
  type OneHopE2E,
} from '@/test/background/endToEndHarness';
import { fileUri } from '@/test/background/memoryWorkspace';
import {
  DEPENDENCY_SECTION,
  mainWorkspace,
  MUTUAL_A,
  MUTUAL_B,
  mutual,
  promptsFor,
  renamedOrder,
  sectionOf,
  SERVICE_PATH,
  summarised,
  type Files,
} from '@/test/background/oneHopE2EFixtures';
import {
  AUDIT,
  ORDER,
  REPOSITORY,
  SERVICE,
} from '@/test/context/oneHopWorkspace';
import { initParser } from '@/test/context/parserSetup';
import { HEURISTIC_CATEGORIES } from '@/prompts/heuristics';
import { answer, candidate, type Behaviour } from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * MFTC-24: what worked before still works with the one-hop wiring in place (US6, constitution
 * XVI), and the index, A's context and A's hints follow every lifecycle event (US5). The
 * production assembly, the real index and the real detector, with the scripted fake client.
 */

const QUIET = DEFAULT_QUIET_MS;
const COOL = DEFAULT_COOLDOWN_MS;
const CATEGORIES = HEURISTIC_CATEGORIES.length;
/** `OrderService.java` declares two types, each analysed in every category. */
const PER_ANALYSIS = 2 * CATEGORIES;

beforeAll(() => {
  initParser();
});

function tagged(tag: string): Behaviour {
  return answer(candidate('abstraction', { benefit: `benefit ${tag}` }));
}

function shown(e2e: OneHopE2E, doc: E2EDoc): string {
  return JSON.stringify(e2e.visible(doc));
}

async function analyse(e2e: OneHopE2E): Promise<void> {
  await e2e.tick(QUIET);
  await flush(50);
}

/** Past every deadline still ahead, twice over, so whatever is pending has started. */
async function drain(e2e: OneHopE2E): Promise<void> {
  await e2e.tick(2 * (QUIET + COOL));
  await flush(50);
}

/** B's summary as a prompt carried it. */
function orderSection(prompt: string): string {
  return sectionOf(prompt) ?? '';
}

interface Session {
  readonly e2e: OneHopE2E;
  readonly doc: E2EDoc;
  readonly script: Record<string, Behaviour>;
  readonly b1: string;
}

async function analysedOnce(files: Files = mainWorkspace()): Promise<Session> {
  const script: Record<string, Behaviour> = { abstraction: tagged('B1') };
  const e2e = await startOneHopE2E({ script, oneHop: { files } });
  const doc = e2e.open(SERVICE_PATH);
  await analyse(e2e);
  expect(e2e.started()).toBe(1);
  expect(shown(e2e, doc)).toContain('benefit B1');
  return { e2e, doc, script, b1: e2e.hop.disk.files.get(ORDER) ?? '' };
}

/** A file that imports A, for the "no chain" check. */
const CALLER_PATH = 'app/Caller.java';
const CALLER = `package app;\n\nimport app.OrderService;\n\npublic class Caller {\n  int run(OrderService service) {\n    return 0;\n  }\n}\n`;

describe('end to end: everything that worked before still works (MFTC-24 US6)', () => {
  it('E2E-97 current-file scope over the one-hop fixtures: nothing read, no section, the same calls', async () => {
    const e2e = await startOneHopE2E({
      script: { abstraction: tagged('A') },
      oneHop: { files: mainWorkspace(), scope: 'currentFile' },
    });
    const doc = e2e.open(SERVICE_PATH);
    await analyse(e2e);
    for (const uri of [ORDER, REPOSITORY, AUDIT]) {
      expect(e2e.hop.readCount(uri)).toBe(0);
    }
    const prompts = promptsFor(e2e.claude.calls, SERVICE);
    expect(prompts).toHaveLength(PER_ANALYSIS);
    expect(prompts.some((p) => p.includes(DEPENDENCY_SECTION))).toBe(false);

    // BA-18's harness with no index at all, over the same A text.
    const plain = startE2E({ script: { abstraction: tagged('A') } });
    const plainDoc = plain.open(SERVICE_PATH, doc.getText());
    await plain.tick(QUIET);
    await flush(50);
    expect(plain.analyses()).toBe(e2e.analyses());
    expect(plain.claude.calls.map((c) => c.user)).toEqual(
      e2e.claude.calls.map((c) => c.user),
    );
    expect(plain.visible(plainDoc)).toEqual(e2e.visible(doc));
    plain.shutdown();
    e2e.shutdown();
  });

  it.each<[MftcApplicability, boolean]>([
    ['backgroundOnly', false],
    ['backgroundAndManual', true],
  ])(
    'E2E-98 the manual path under %s: its own context only, and nothing of the background touched',
    async (applicability, withContext) => {
      const { e2e, doc } = await analysedOnce();
      const backgroundSection = sectionOf(
        promptsFor(e2e.claude.calls, SERVICE)[0] ?? '',
      );
      const snapshot = () =>
        JSON.stringify({
          files: e2e.assembly.scheduler.files(),
          cache: e2e.cacheStore.keys().map((k) => [k, e2e.cacheStore.get(k)]),
          ledger: e2e.quotaStore.read(),
          calls: e2e.claude.calls.length,
        });
      const before = snapshot();

      const manual = await manualDependencyContext(
        { fileUri: SERVICE, content: doc.getText() },
        { scope: 'oneHopImports', applicability },
        {
          index: e2e.hop.index,
          readText: e2e.hop.readText,
          hash: sha256Hex,
          summarise: extractSummary,
          limits: DEFAULT_CONTEXT_LIMITS,
          log: () => {},
        },
      );
      const sent = manual.dependencies;
      if (withContext) {
        // The same bounded section the background sent for the same A and B.
        expect(sent).toBeDefined();
        expect(
          sent === undefined ? undefined : createDependencySection(sent),
        ).toBe(backgroundSection);
        expect(manual.mode).toBe('multi-file');
      } else {
        expect(sent).toBeUndefined();
        expect(manual.mode).toBe('single-file');
      }
      expect(snapshot()).toBe(before);
      e2e.shutdown();
    },
  );

  it('E2E-99 an accepted annotation survives a change to B, with no chain in A’s importers', async () => {
    const { e2e, doc, b1 } = await analysedOnce({
      ...mainWorkspace(),
      [fileUri(CALLER_PATH)]: CALLER,
    });
    const [line] = e2e.visible(doc).map((s) => s.line);
    expect(await e2e.click(doc, line ?? -1)).toBe('previewed');
    e2e.accept(doc, e2e.pendingIds(doc)[0] ?? '');
    const accepted = doc.getText();
    expect(accepted).toContain('@TechnicalCredit({');
    await drain(e2e);

    await e2e.hop.write(ORDER, renamedOrder(b1));
    await drain(e2e);
    expect(doc.getText()).toBe(accepted);
    // Nothing but A was ever scheduled: Accept and B's change started no other file.
    expect(e2e.assembly.scheduler.files().map((f) => f.fileUri)).toEqual([
      SERVICE,
    ]);

    const started = e2e.started();
    e2e.open(CALLER_PATH);
    await drain(e2e);
    await drain(e2e);
    expect(e2e.started()).toBe(started + 1);
    expect(promptsFor(e2e.claude.calls, fileUri(CALLER_PATH))).toHaveLength(
      CATEGORIES,
    );
    expect(doc.getText()).toBe(accepted);
    e2e.shutdown();
  });
});

describe('end to end: edits, saves, renames and restarts keep everything current (MFTC-24 US5)', () => {
  it('E2E-90 unsaved edits in an open B, then closing it unsaved', async () => {
    const { e2e, doc, script, b1 } = await analysedOnce();
    const b = e2e.open('domain/Order.java');
    await drain(e2e);
    script.abstraction = tagged('B2');

    e2e.edit(b, renamedOrder(b.getText()));
    await e2e.hop.index.settled();
    await drain(e2e);
    // A's next input is the editor's unsaved text; the disk never changed.
    expect(e2e.hop.disk.files.get(ORDER)).toBe(b1);
    const prompts = promptsFor(e2e.claude.calls, SERVICE);
    expect(prompts).toHaveLength(2 * PER_ANALYSIS);
    for (const prompt of prompts.slice(-PER_ANALYSIS)) {
      expect(orderSection(prompt)).toContain('totalQuantity');
    }
    expect(shown(e2e, doc)).toContain('benefit B2');

    // Closed unsaved, B is the disk's again: A is decided once more, and its A+B1 result is
    // cached, so no call is made.
    const stats = e2e.assembly.scheduler.dependencyStats();
    e2e.close(b);
    await e2e.hop.index.settled();
    await drain(e2e);
    const entry = e2e.hop.index.entryOf(ORDER);
    expect(entry?.source).toBe('disk');
    expect(entry?.contentHash).toBe(sha256Hex(b1));
    expect(promptsFor(e2e.claude.calls, SERVICE)).toHaveLength(
      2 * PER_ANALYSIS,
    );
    const after = e2e.assembly.scheduler.dependencyStats();
    expect(after.queued).toBe(stats.queued + 1);
    expect(after.cacheHits).toBe(stats.cacheHits + 1);
    expect(shown(e2e, doc)).toContain('benefit B1');
    e2e.shutdown();
  });

  it('E2E-91 a disk change to a closed B: the index has the new hash, and A gets exactly 1 call', async () => {
    const { e2e, b1 } = await analysedOnce();
    const b2 = renamedOrder(b1);
    await e2e.hop.write(ORDER, b2);
    expect(e2e.hop.index.entryOf(ORDER)?.contentHash).toBe(sha256Hex(b2));
    await drain(e2e);
    expect(e2e.started()).toBe(2);
    expect(promptsFor(e2e.claude.calls, SERVICE)).toHaveLength(
      2 * PER_ANALYSIS,
    );
    e2e.shutdown();
  });

  it('E2E-92 B renamed, then deleted: A follows each, hidden at once, one call each', async () => {
    const { e2e, doc } = await analysedOnce();
    const moved = fileUri('domain/OrderMoved.java');
    const target = () =>
      e2e.hop.index
        .resolutionOf(SERVICE)
        ?.resolutions.find((r) => r.target === ORDER || r.target === moved);

    // Renamed: `domain.Order` is still declared, now in the new file, so it resolves there.
    await e2e.hop.rename(ORDER, moved);
    expect(target()?.target).toBe(moved);
    expect(e2e.visible(doc)).toEqual([]);
    await drain(e2e);
    expect(e2e.started()).toBe(2);
    expect(
      summarised(promptsFor(e2e.claude.calls, SERVICE).at(-1) ?? ''),
    ).toEqual(['domain/OrderMoved.java', 'domain/OrderRepository.java']);
    expect(e2e.visible(doc).length).toBeGreaterThan(0);

    // Deleted: nothing declares it, so the import no longer resolves.
    await e2e.hop.delete(moved);
    expect(target()).toBeUndefined();
    expect(e2e.visible(doc)).toEqual([]);
    await drain(e2e);
    expect(e2e.started()).toBe(3);
    const last = promptsFor(e2e.claude.calls, SERVICE).at(-1) ?? '';
    expect(summarised(last)).toEqual(['domain/OrderRepository.java']);
    expect(last).toContain('unresolved=1');
    e2e.shutdown();
  });

  it('E2E-93 A renamed: the index forgets the old URI, and the new one has only its own hints', async () => {
    const { e2e, doc } = await analysedOnce();
    const text = doc.getText();
    const renamed = fileUri('app/OrderFacade.java');
    const reopened = await e2e.hop.rename(SERVICE, renamed);
    if (reopened === undefined) {
      throw new Error('A was open, so the rename reopens it');
    }

    expect(e2e.hop.index.entryOf(SERVICE)).toBeUndefined();
    expect(e2e.hop.index.importersOf(ORDER).importers).toContain(renamed);
    expect(e2e.hop.index.importersOf(ORDER).importers).not.toContain(SERVICE);
    const underOld = e2e.assembly.suggestions.suggestionsFor({
      fileUri: SERVICE,
      contentHash: sha256Hex(text),
      detectorVersion: e2e.assembly.detector.version,
      lineCount: text.split('\n').length,
    });
    expect(underOld).toEqual([]);
    expect(e2e.visible(reopened)).toEqual([]);

    await drain(e2e);
    expect(e2e.started()).toBe(2);
    expect(promptsFor(e2e.claude.calls, renamed)).toHaveLength(PER_ANALYSIS);
    expect(e2e.visible(reopened).length).toBeGreaterThan(0);
    e2e.shutdown();
  });

  it('E2E-94 restart with A and B unchanged: no call, and the cache answers the moment the scan ends', async () => {
    const { e2e, doc } = await analysedOnce();
    const lines = e2e.visible(doc).map((s) => s.line);
    e2e.close(doc);

    const next = await restartOneHop(e2e, { oneHop: { holdScan: true } });
    const reopened = next.open(SERVICE_PATH);
    await next.tick(QUIET + COOL);
    await flush(50);
    // Until B is indexed, A's selection can't be the one its result was stored under: a miss,
    // and under one-hop scope a miss waits for the first scan, sending nothing (card 21).
    expect(next.visible(reopened)).toEqual([]);
    expect(next.started()).toBe(0);
    expect(next.assembly.scheduler.fileState(W, SERVICE)?.waitingFor).toBe(
      'slot',
    );

    // Decided again as the scan ends, with no time passing: the stored result, 0 calls.
    await next.hop.finishScan();
    await flush(50);
    expect(next.visible(reopened).map((s) => s.line)).toEqual(lines);
    expect(next.latest(reopened)?.source).toBe('cache');
    await drain(next);
    expect(next.started()).toBe(0);
    expect(next.claude.calls).toEqual([]);
    next.shutdown();
  });

  it('E2E-95 a detector change: A is analysed once more under the new version, and the old result is neither shown nor reused', async () => {
    const { e2e, doc } = await analysedOnce();
    const realVersion = e2e.assembly.detector.version;

    e2e.assembly.detector.setMode('mock');
    expect(e2e.visible(doc)).toEqual([]);
    e2e.events.rescan([doc]);
    await e2e.tick(COOL + 5000);
    await flush(50);
    expect(e2e.started()).toBe(2);
    expect(e2e.assembly.detector.version).not.toBe(realVersion);
    expect(e2e.visible(doc).length).toBeGreaterThan(0);
    expect(e2e.visible(doc).every((s) => s.mock)).toBe(true);
    await drain(e2e);
    expect(e2e.started()).toBe(2);
    e2e.shutdown();
  });

  it('E2E-96 A and B import each other, both open: no loop', async () => {
    const e2e = await startOneHopE2E({
      script: { abstraction: tagged('M') },
      oneHop: { files: mutual() },
    });
    const left = e2e.open(MUTUAL_A);
    const right = e2e.open(MUTUAL_B);
    await drain(e2e);
    expect(e2e.started()).toBe(2);
    expect(
      summarised(promptsFor(e2e.claude.calls, fileUri(MUTUAL_A))[0] ?? ''),
    ).toEqual(['mutual/Right.java']);
    expect(
      summarised(promptsFor(e2e.claude.calls, fileUri(MUTUAL_B))[0] ?? ''),
    ).toEqual(['mutual/Left.java']);

    // One edit to B that changes its summary: B's own analysis, and exactly one for A.
    e2e.edit(right, right.getText().replace('int size()', 'public int size()'));
    await e2e.hop.index.settled();
    for (let round = 0; round < 4; round++) {
      await drain(e2e);
    }
    expect(e2e.started()).toBe(4);
    expect(promptsFor(e2e.claude.calls, fileUri(MUTUAL_A))).toHaveLength(
      2 * CATEGORIES,
    );
    expect(promptsFor(e2e.claude.calls, fileUri(MUTUAL_B))).toHaveLength(
      2 * CATEGORIES,
    );
    expect(e2e.visible(left).length).toBeGreaterThan(0);
    expect(
      e2e.assembly.scheduler.fileState(W, fileUri(MUTUAL_A))?.pending,
    ).toBeUndefined();
    e2e.shutdown();
  });
});
