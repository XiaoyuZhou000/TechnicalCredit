import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_QUIET_MS,
} from '@/background/scheduler/scheduler';
import {
  flush,
  restartOneHop,
  startOneHopE2E,
  W,
  type E2EDoc,
  type OneHopE2E,
} from '@/test/background/endToEndHarness';
import { fileUri } from '@/test/background/memoryWorkspace';
import {
  mainWorkspace,
  promptsFor,
  renamedOrder,
  sectionOf,
  SERVICE_PATH,
  summarised,
  typeLines,
  type Files,
} from '@/test/background/oneHopE2EFixtures';
import { ORDER, SERVICE } from '@/test/context/oneHopWorkspace';
import { initParser } from '@/test/context/parserSetup';
import { HEURISTIC_CATEGORIES } from '@/prompts/heuristics';
import {
  answer,
  candidate,
  hold,
  type Behaviour,
} from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * MFTC-24 (constitution XIII, XIV): a change to an imported file B reschedules its open importer
 * A on time and within every limit (US3), and nothing computed against an older B is ever shown
 * on A (US4). The production assembly, the real index and the real detector, with the scripted
 * fake Claude client's hold and release driving each race window.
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

function heldAs(tag: string): Behaviour {
  return hold(candidate('abstraction', { benefit: `benefit ${tag}` }));
}

function shown(e2e: OneHopE2E, doc: E2EDoc): string {
  return JSON.stringify(e2e.visible(doc));
}

/** Runs past the quiet period and lets the analysis and its delivery settle. */
async function analyse(e2e: OneHopE2E): Promise<void> {
  await e2e.tick(QUIET);
  await flush(50);
}

/** Past every deadline still ahead, twice over, so whatever is pending has started. */
async function drain(e2e: OneHopE2E): Promise<void> {
  await e2e.tick(2 * (QUIET + COOL));
  await flush(50);
}

interface Session {
  readonly e2e: OneHopE2E;
  readonly doc: E2EDoc;
  /** The fake client reads it on every call, so a test can change what Claude answers. */
  readonly script: Record<string, Behaviour>;
  /** B's text when A was first analysed. */
  readonly b1: string;
}

/** A one-hop session with A analysed once against B1, its hints tagged `B1`. */
async function analysedOnce(files: Files = mainWorkspace()): Promise<Session> {
  const script: Record<string, Behaviour> = { abstraction: tagged('B1') };
  const e2e = await startOneHopE2E({ script, oneHop: { files } });
  const doc = e2e.open(SERVICE_PATH);
  await analyse(e2e);
  expect(e2e.started()).toBe(1);
  expect(shown(e2e, doc)).toContain('benefit B1');
  return { e2e, doc, script, b1: e2e.hop.disk.files.get(ORDER) ?? '' };
}

/** When A's latest work settled, from the scheduler's own view. */
function settledAt(e2e: OneHopE2E): number {
  const at = e2e.assembly.scheduler.fileState(W, SERVICE)?.lastSettledAt;
  if (at === undefined) {
    throw new Error('A has not settled');
  }
  return at;
}

/**
 * The fingerprints A's stored cache entries are keyed by, read back from the store as the next
 * session would read them. (The cache keeps each entry's findings and identity; the context
 * record a result carried isn't part of what it reads back.)
 */
function storedForA(e2e: OneHopE2E): string[] {
  return e2e.cacheStore
    .keys()
    .filter((key) => key.includes(JSON.stringify(SERVICE)))
    .flatMap((key) => {
      const scope = e2e.cacheStore.get(key) as
        | { readonly entries?: readonly { readonly contentHash: string }[] }
        | undefined;
      return (scope?.entries ?? []).map((entry) => entry.contentHash);
    });
}

/** The fingerprint a fresh analysis of A stores when B's text is `order`. */
async function fingerprintFor(order: string): Promise<string> {
  const e2e = await startOneHopE2E({
    oneHop: { files: { ...mainWorkspace(), [ORDER]: order } },
  });
  e2e.open(SERVICE_PATH);
  await analyse(e2e);
  const [key] = storedForA(e2e);
  e2e.shutdown();
  if (key === undefined) {
    throw new Error('the reference analysis stored nothing');
  }
  return key;
}

/** Settles held calls until none is left: A's types are analysed one after another. */
async function releaseRun(e2e: OneHopE2E): Promise<void> {
  while (e2e.claude.held() > 0) {
    e2e.claude.releaseAll();
    await flush(20);
  }
}

/** B's summary as A's prompt carried it. */
function orderSection(prompt: string): string {
  return sectionOf(prompt) ?? '';
}

/** The last analysis's prompts for A. */
function latestPrompts(e2e: OneHopE2E): string[] {
  return promptsFor(e2e.claude.calls, SERVICE).slice(-PER_ANALYSIS);
}

/** card 23's five importers of `domain.Order`, beside `OrderService.java`: six in all. */
const IMPORTERS = [1, 2, 3, 4, 5].map((n) => ({
  path: `app/S${n}.java`,
  text: `package app;\n\nimport domain.Order;\n\npublic class S${n} {\n  int count(Order order) {\n    return order.lineCount();\n  }\n}\n`,
}));

/** Two files with no imports, to hold both call slots. */
const BYSTANDERS = [1, 2].map((n) => ({
  path: `other/P${n}.java`,
  text: `package other;\n\npublic class P${n} {\n  int size() {\n    return ${n};\n  }\n}\n`,
}));

function withExtra(
  extra: readonly { readonly path: string; readonly text: string }[],
): Files {
  return {
    ...mainWorkspace(),
    ...Object.fromEntries(extra.map((f) => [fileUri(f.path), f.text])),
  };
}

/** All six importers open and analysed once; S5 re-reported last, so it is the most recent. */
async function sixImporters() {
  const script: Record<string, Behaviour> = { abstraction: tagged('B1') };
  const e2e = await startOneHopE2E({
    script,
    oneHop: { files: withExtra(IMPORTERS) },
  });
  const docs = [
    e2e.open(SERVICE_PATH),
    ...IMPORTERS.map((f) => e2e.open(f.path)),
  ];
  await drain(e2e);
  await drain(e2e);
  expect(e2e.started()).toBe(6);
  for (const doc of docs) {
    expect(shown(e2e, doc)).toContain('benefit B1');
  }
  await e2e.tick(100);
  e2e.open('app/S5.java');
  await flush(10);
  return { e2e, docs, script };
}

describe('end to end: a change to B reschedules A (MFTC-24 US3)', () => {
  it.each([
    ['the cooldown', 0],
    ['the quiet period', COOL],
  ])(
    'E2E-70 a change to B starts A at max(change + quiet, completion + cooldown): %s ends last',
    async (_, wait) => {
      const { e2e, b1 } = await analysedOnce();
      const settled = settledAt(e2e);
      await e2e.tick(wait);
      const changeAt = e2e.clock.now();
      await e2e.hop.write(ORDER, renamedOrder(b1));

      const deadline = Math.max(changeAt + QUIET, settled + COOL);
      const state = e2e.assembly.scheduler.fileState(W, SERVICE);
      expect(state?.eligibleAt).toBe(deadline);
      expect(state?.waitingFor).toBe(wait === 0 ? 'cooldown' : 'quiet');
      await e2e.until(deadline - 1);
      await flush(20);
      expect(e2e.started()).toBe(1);
      await e2e.until(deadline);
      await flush(50);
      expect(e2e.started()).toBe(2);

      // A's text never changed, yet its fingerprint did: one stored entry per B.
      expect(storedForA(e2e)).toEqual([
        await fingerprintFor(b1),
        await fingerprintFor(renamedOrder(b1)),
      ]);
      e2e.shutdown();
    },
  );

  it('E2E-71 three changes to B in A’s quiet period collapse to one call', async () => {
    const { e2e, b1 } = await analysedOnce();
    await e2e.until(settledAt(e2e) + COOL);
    for (const name of ['firstName', 'secondName', 'thirdName']) {
      await e2e.hop.write(ORDER, renamedOrder(b1, name));
      await e2e.tick(500);
    }
    const lastChange = e2e.clock.now() - 500;
    await e2e.until(lastChange + QUIET - 1);
    await flush(20);
    expect(e2e.started()).toBe(1);
    await drain(e2e);

    expect(e2e.started()).toBe(2);
    expect(e2e.claude.calls).toHaveLength(2 * PER_ANALYSIS);
    for (const prompt of latestPrompts(e2e)) {
      expect(orderSection(prompt)).toContain('thirdName');
      expect(orderSection(prompt)).not.toMatch(
        /firstName|secondName|lineCount/,
      );
    }
    e2e.shutdown();
  });

  it('E2E-72 B changes during A’s call: exactly one follow-up, for the latest A and B', async () => {
    const { e2e, doc, script, b1 } = await analysedOnce();
    await e2e.until(settledAt(e2e) + COOL);
    script.abstraction = heldAs('B2');
    await e2e.hop.write(ORDER, renamedOrder(b1, 'secondName'));
    await analyse(e2e);
    expect(e2e.started()).toBe(2);
    expect(e2e.claude.held()).toBe(1);

    // A's request runs; B changes again: work waits behind it, and no second request starts.
    await e2e.hop.write(ORDER, renamedOrder(b1, 'thirdName'));
    const state = e2e.assembly.scheduler.fileState(W, SERVICE);
    expect(state?.active).toBeDefined();
    expect(state?.pending).toBeDefined();
    await e2e.tick(QUIET + COOL);
    await flush(20);
    expect(e2e.started()).toBe(2);
    expect(e2e.claude.held()).toBe(1);

    await releaseRun(e2e);
    script.abstraction = tagged('B3');
    await drain(e2e);
    expect(e2e.started()).toBe(3);
    for (const prompt of latestPrompts(e2e)) {
      expect(summarised(prompt)).toContain('domain/Order.java');
      expect(orderSection(prompt)).toContain('thirdName');
    }
    expect(shown(e2e, doc)).toContain('benefit B3');
    expect(shown(e2e, doc)).not.toContain('benefit B2');
    await drain(e2e);
    expect(e2e.started()).toBe(3);
    e2e.shutdown();
  });

  it('E2E-73 an unchanged save of B starts nothing for A', async () => {
    const { e2e, doc } = await analysedOnce();
    const queued = e2e.assembly.scheduler.dependencyStats().queued;
    const aPrompts = promptsFor(e2e.claude.calls, SERVICE).length;

    const b = e2e.open('domain/Order.java');
    await drain(e2e);
    // B is open in its own right now, so it is analysed as itself, once.
    expect(e2e.started()).toBe(2);
    e2e.save(b);
    await drain(e2e);

    expect(e2e.started()).toBe(2);
    expect(e2e.assembly.scheduler.dependencyStats().queued).toBe(queued);
    expect(promptsFor(e2e.claude.calls, SERVICE)).toHaveLength(aPrompts);
    expect(shown(e2e, doc)).toContain('benefit B1');
    e2e.shutdown();
  });

  it('E2E-74 a closed A isn’t analysed because B changed; reopened, it is decided against the new B', async () => {
    const { e2e, doc, b1 } = await analysedOnce();
    e2e.close(doc);
    await e2e.hop.write(ORDER, renamedOrder(b1));
    await drain(e2e);
    expect(e2e.started()).toBe(1);

    const reopened = e2e.open(SERVICE_PATH);
    await flush(20);
    // The result for A+B1 is cached, but it isn't for this B.
    expect(e2e.visible(reopened)).toEqual([]);
    await drain(e2e);
    expect(e2e.started()).toBe(2);
    for (const prompt of latestPrompts(e2e)) {
      expect(orderSection(prompt)).toContain('totalQuantity');
      expect(orderSection(prompt)).not.toContain('lineCount');
    }
    expect(shown(e2e, reopened)).toContain('benefit B1');
    e2e.shutdown();
  });

  it('E2E-75 six importers of B: fan-out 4, concurrency 2, counters exact', async () => {
    const { e2e, script } = await sixImporters();
    await e2e.tick(COOL);
    await flush(20);
    script.abstraction = heldAs('B2');
    const before = e2e.claude.calls.length;
    await e2e.hop.write(
      ORDER,
      renamedOrder(e2e.hop.disk.files.get(ORDER) ?? ''),
    );

    expect(e2e.logs).toContainEqual(
      expect.stringContaining(
        `dependency changed ${ORDER}: relevant=6 scheduled=4 capped=2`,
      ),
    );
    expect(e2e.assembly.scheduler.dependencyStats()).toMatchObject({
      queued: 4,
      capped: 2,
    });

    let maxRunning = 0;
    for (let round = 0; round < 6; round++) {
      await e2e.tick(QUIET + COOL);
      await flush(20);
      maxRunning = Math.max(maxRunning, e2e.assembly.scheduler.running());
      e2e.claude.releaseAll();
      await flush(20);
    }
    expect(maxRunning).toBe(2);
    expect(e2e.started()).toBe(6 + 4);

    // Most recently reported first, then by URI: S5 was re-reported last.
    const firstOf = (call: { readonly user: string }) =>
      /^File: \/w\/(.+)$/m.exec(call.user)?.[1];
    const order = [
      ...new Set(
        e2e.claude.calls
          .slice(before)
          .filter((call) => call.kind === 'heuristic')
          .map(firstOf),
      ),
    ];
    expect(order).toEqual([
      'app/S5.java',
      'app/OrderService.java',
      'app/S1.java',
      'app/S2.java',
    ]);
    expect(e2e.assembly.scheduler.dependencyStats()).toEqual({
      queued: 4,
      capped: 2,
      cacheHits: 0,
      calls: 4,
      held: 2,
      rechecked: 0,
    });
    e2e.shutdown();
  });
});

describe('end to end: nothing computed against an older B is shown on A (MFTC-24 US4)', () => {
  it('E2E-80 B changes during A’s call: its findings are never shown; stored under A+B1 only', async () => {
    const script: Record<string, Behaviour> = { abstraction: heldAs('B1') };
    const e2e = await startOneHopE2E({
      script,
      oneHop: { files: mainWorkspace() },
    });
    const doc = e2e.open(SERVICE_PATH);
    const b1 = e2e.hop.disk.files.get(ORDER) ?? '';
    await analyse(e2e);
    expect(e2e.claude.held()).toBe(1);

    const b2 = renamedOrder(b1);
    await e2e.hop.write(ORDER, b2);
    await releaseRun(e2e);
    script.abstraction = tagged('B2');
    await flush(50);
    expect(shown(e2e, doc)).not.toContain('benefit B1');
    const [k1, k2] = [await fingerprintFor(b1), await fingerprintFor(b2)];
    expect(storedForA(e2e)).toEqual([k1]);

    for (let step = 0; step < 4; step++) {
      await e2e.tick((QUIET + COOL) / 2);
      await flush(20);
      expect(shown(e2e, doc)).not.toContain('benefit B1');
    }
    expect(e2e.started()).toBe(2);
    expect(shown(e2e, doc)).toContain('benefit B2');
    expect(storedForA(e2e)).toEqual([k1, k2]);
    e2e.shutdown();
  });

  it('E2E-81 B changes while A waits for a slot: A’s A+B1 decision sends no request', async () => {
    const script: Record<string, Behaviour> = { abstraction: heldAs('P') };
    const e2e = await startOneHopE2E({
      script,
      oneHop: { files: withExtra(BYSTANDERS) },
    });
    for (const f of BYSTANDERS) {
      e2e.open(f.path);
    }
    await e2e.tick(100);
    const doc = e2e.open(SERVICE_PATH);
    await analyse(e2e);
    await e2e.tick(100);
    await flush(20);
    expect(e2e.started()).toBe(2);
    expect(e2e.assembly.scheduler.fileState(W, SERVICE)?.waitingFor).toBe(
      'slot',
    );

    const b1 = e2e.hop.disk.files.get(ORDER) ?? '';
    await e2e.hop.write(ORDER, renamedOrder(b1));
    script.abstraction = tagged('B2');
    e2e.claude.releaseAll();
    await drain(e2e);

    // A's queued decision for A+B1 was replaced, so the only request for A is for B2.
    expect(e2e.started()).toBe(3);
    const prompts = promptsFor(e2e.claude.calls, SERVICE);
    expect(prompts).toHaveLength(PER_ANALYSIS);
    for (const prompt of prompts) {
      expect(orderSection(prompt)).toContain('totalQuantity');
      expect(orderSection(prompt)).not.toContain('lineCount');
    }
    expect(shown(e2e, doc)).toContain('benefit B2');
    // Replaced before it ran: no run, so nothing for card 23 to recheck.
    expect(e2e.assembly.scheduler.dependencyStats().rechecked).toBe(0);
    e2e.shutdown();
  });

  it('E2E-81 B changes after A’s run starts, before its first request: nothing is sent, rechecked once', async () => {
    const { e2e, doc, b1 } = await analysedOnce();
    await e2e.until(settledAt(e2e) + COOL);
    await e2e.hop.write(ORDER, renamedOrder(b1, 'secondName'));
    const eligibleAt =
      e2e.assembly.scheduler.fileState(W, SERVICE)?.eligibleAt ?? -1;
    await e2e.until(eligibleAt - 1);
    await flush(20);
    const calls = e2e.claude.calls.length;

    // The run starts on this exact tick; B's text moves before it reads B.
    e2e.clock.advance(1);
    const b3 = renamedOrder(b1, 'thirdName');
    e2e.hop.disk.files.set(ORDER, b3);
    await flush(20);
    expect(e2e.started()).toBe(2);
    expect(e2e.claude.calls).toHaveLength(calls);
    expect(e2e.latest(doc)?.skipped).toBe('inputs-changed');

    await e2e.hop.write(ORDER, b3);
    await drain(e2e);
    expect(e2e.started()).toBe(3);
    expect(promptsFor(e2e.claude.calls, SERVICE)).toHaveLength(
      2 * PER_ANALYSIS,
    );
    for (const prompt of latestPrompts(e2e)) {
      expect(orderSection(prompt)).toContain('thirdName');
    }
    const stats = e2e.assembly.scheduler.dependencyStats();
    expect(stats).toMatchObject({ rechecked: 1, calls: 1 });
    expect(stats.queued).toBe(stats.cacheHits + stats.calls + stats.rechecked);
    e2e.shutdown();
  });

  it('E2E-82 B changes between a completion and its delivery: nothing is shown, and a click is stale', async () => {
    const script: Record<string, Behaviour> = { abstraction: heldAs('B1') };
    const e2e = await startOneHopE2E({
      script,
      oneHop: { files: mainWorkspace() },
    });
    const doc = e2e.open(SERVICE_PATH);
    await analyse(e2e);
    // Release all but A's last call, the one whose answer completes the run.
    while (promptsFor(e2e.claude.calls, SERVICE).length < PER_ANALYSIS) {
      e2e.claude.releaseAll();
      await flush(20);
    }
    expect(e2e.claude.held()).toBe(1);

    // In one turn: the run completes, and B changes before the result is delivered.
    e2e.claude.releaseAll();
    e2e.hop.disk.files.set(
      ORDER,
      renamedOrder(e2e.hop.disk.files.get(ORDER) ?? ''),
    );
    e2e.hop.index.fileChanged(ORDER);
    await e2e.hop.index.settled();
    await flush(50);

    expect(e2e.visible(doc)).toEqual([]);
    // The line A's first type's hint would be on.
    expect(await e2e.click(doc, typeLines(doc.getText())[0] ?? -1)).toBe(
      'stale',
    );
    e2e.shutdown();
  });

  it('E2E-82 B changes between a restart’s cache hit and its delivery: nothing is shown, and a click is stale', async () => {
    const { e2e, doc, b1 } = await analysedOnce();
    const [line] = e2e.visible(doc).map((s) => s.line);
    e2e.close(doc);
    const next = await restartOneHop(e2e);

    const reopened = next.open(SERVICE_PATH);
    next.hop.disk.files.set(ORDER, renamedOrder(b1));
    next.hop.index.fileChanged(ORDER);
    await next.hop.index.settled();
    await flush(50);

    expect(next.visible(reopened)).toEqual([]);
    expect(await next.click(reopened, line ?? 0)).toBe('stale');
    next.shutdown();
  });

  it('E2E-83 B returns to B1 before A’s new decision: the hints come back with no call', async () => {
    const { e2e, doc, b1 } = await analysedOnce();
    const lines = e2e.visible(doc).map((s) => s.line);
    await e2e.hop.write(ORDER, renamedOrder(b1));
    expect(e2e.visible(doc)).toEqual([]);

    await e2e.hop.write(ORDER, b1);
    expect(e2e.visible(doc).map((s) => s.line)).toEqual(lines);
    await drain(e2e);
    expect(e2e.started()).toBe(1);
    expect(e2e.visible(doc).map((s) => s.line)).toEqual(lines);
    expect(shown(e2e, doc)).toContain('benefit B1');
    e2e.shutdown();
  });

  it('E2E-84 hints leave at once while A’s re-analysis is capped', async () => {
    const { e2e, docs } = await sixImporters();
    await e2e.tick(COOL);
    await e2e.hop.write(
      ORDER,
      renamedOrder(e2e.hop.disk.files.get(ORDER) ?? ''),
    );
    // S3 and S4 are past the fan-out bound: nothing pending, and still hidden.
    for (const doc of docs) {
      expect(e2e.visible(doc)).toEqual([]);
    }
    for (const path of ['app/S3.java', 'app/S4.java']) {
      expect(
        e2e.assembly.scheduler.fileState(W, fileUri(path))?.pending,
      ).toBeUndefined();
    }
    e2e.shutdown();
  });

  it('E2E-84 hints leave at once while A’s re-analysis waits for a slot', async () => {
    const { e2e, doc, script, b1 } = await analysedOnce(withExtra(BYSTANDERS));
    script.abstraction = heldAs('P');
    for (const f of BYSTANDERS) {
      e2e.open(f.path);
    }
    await analyse(e2e);
    expect(e2e.started()).toBe(3);

    await e2e.hop.write(ORDER, renamedOrder(b1));
    expect(e2e.visible(doc)).toEqual([]);
    await e2e.tick(QUIET + COOL);
    await flush(20);
    expect(e2e.assembly.scheduler.fileState(W, SERVICE)?.waitingFor).toBe(
      'slot',
    );
    expect(e2e.visible(doc)).toEqual([]);
    e2e.claude.releaseAll();
    e2e.shutdown();
  });

  it('E2E-84 hints leave at once while A’s re-analysis is held by the live gate', async () => {
    const { e2e, doc, b1 } = await analysedOnce();
    e2e.setLiveEnabled(false);
    await flush(20);
    expect(shown(e2e, doc)).toContain('benefit B1');

    await e2e.hop.write(ORDER, renamedOrder(b1));
    expect(e2e.visible(doc)).toEqual([]);
    await drain(e2e);
    expect(e2e.started()).toBe(1);
    expect(e2e.visible(doc)).toEqual([]);
    e2e.shutdown();
  });
});
