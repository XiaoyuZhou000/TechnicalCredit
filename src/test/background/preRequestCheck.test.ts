import { ResultCache, sha256Hex } from '@/background/cache/resultCache';
import { BackgroundDetector } from '@/background/detector/backgroundDetector';
import type {
  AnalysisGuard,
  Detector,
  DetectorInput,
} from '@/background/detector/detector';
import { RealDetector } from '@/background/detector/realDetector';
import {
  LiveController,
  modeAdmission,
  RESERVE_PER_ANALYSIS,
} from '@/background/live/liveController';
import { QuotaLedger } from '@/background/live/quotaLedger';
import { MemoryQuotaStore } from '@/background/live/quotaStore';
import { Scheduler } from '@/background/scheduler/scheduler';
import type {
  ContextSelection,
  DependencyContext,
} from '@/context/dependencyContext/types';
import { createFakeTimers } from '@/test/background/fakeTimers';
import {
  A_URI,
  B_URI,
  HASH,
  ScriptedDetector,
  W,
  selectionFor,
  settle,
  snapshot,
} from '@/test/background/fingerprintScheduler';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';
import { initParser } from '@/test/context/parserSetup';
import {
  answer,
  candidate,
  createFakeClaude,
  type FakeClaude,
} from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 23 US3: a one-hop job whose inputs moved before its first request sends nothing, starts no
 * cooldown, is never charged and is decided again (constitution XIV, research R1–R3). The real
 * detector over a fake Claude client, with a context build the test releases.
 */

beforeAll(() => {
  initParser();
});

const TEXT =
  'package app;\n\nimport domain.B;\n\npublic class A {\n  B b;\n}\n';
const TEXT2 =
  'package app;\n\nimport domain.B;\n\npublic class A {\n  B b;\n  int n;\n}\n';
const B1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
const B2 = selectionFor(TEXT, [[B_URI, HASH.B2]]);
const QUIET = 3000;
const SCRIPT = { abstraction: answer(candidate('abstraction')) };

/** What the builder returns for `selection`, having read `read` for its one candidate. */
function context(
  selection: ContextSelection,
  read = selection.candidates[0]?.contentHash ?? '',
): DependencyContext {
  const uri = selection.candidates[0]?.uri ?? B_URI;
  const selected = selection.candidates[0]?.contentHash;
  return {
    summaries: [
      {
        uri,
        contentHash: read,
        path: 'domain/B.java',
        lines: ['public class B {}'],
        droppedMembers: 0,
      },
    ],
    omitted: {},
    partial: false,
    chars: 17,
    changed: read === selected ? 0 : 1,
    unreadable: 0,
    read: [{ uri, contentHash: read }],
  };
}

interface Build {
  readonly selection: ContextSelection;
  resolve(built: DependencyContext | undefined): void;
}

function realDetector(claude: FakeClaude, clock = createFakeTimers()) {
  const builds: Build[] = [];
  const detector = new RealDetector({
    client: claude.client,
    adrsFor: () => [],
    clock,
    fileNameOf: () => 'A.java',
    buildContext: (selection) =>
      new Promise((resolve) => builds.push({ selection, resolve })),
  });
  return { detector, builds };
}

/**
 * Lets the detector's awaits run until `done` holds. Bounded by real time, not rounds: the first
 * parse after start-up loads the grammar, which can take many event-loop turns.
 */
async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!done() && Date.now() < deadline) {
    await settle();
  }
}

function setup(initial: ContextSelection | undefined) {
  const clock = createFakeTimers();
  const claude = createFakeClaude(SCRIPT);
  const real = realDetector(claude, clock);
  let version = real.detector.version;
  const guards: (AnalysisGuard | undefined)[] = [];
  // Records the guard and lets a test move the version; otherwise the real detector as is.
  const detector: Detector = {
    id: real.detector.id,
    get version() {
      return version;
    },
    analyse: (input: DetectorInput, signal: AbortSignal, guard) => {
      guards.push(guard);
      return real.detector.analyse(input, signal, guard);
    },
  };
  let current = initial;
  const lines: string[] = [];
  const cacheStore = createMemoryCacheStore();
  const scheduler = new Scheduler({
    inner: { submit: () => {}, closed: () => {} },
    detector,
    cache: new ResultCache({ store: cacheStore, now: () => clock.now() }),
    hash: sha256Hex,
    log: (line) => lines.push(line),
    clock,
    quietMs: QUIET,
    cooldownMs: 10_000,
    maxConcurrent: 2,
    selectContext: (s) => (s.fileUri === A_URI ? current : undefined),
  });
  return {
    clock,
    claude,
    builds: real.builds,
    guards,
    lines,
    scheduler,
    select: (next: ContextSelection | undefined) => {
      current = next;
    },
    setVersion: (next: string) => {
      version = next;
    },
    has: (text: string) => lines.some((l) => l.includes(text)),
    state: () => scheduler.fileState(W, A_URI),
  };
}

/** Opens A and lets its first one-hop run reach the context build. */
async function startFirst(s: ReturnType<typeof setup>) {
  s.scheduler.submit(snapshot(TEXT));
  s.clock.advance(QUIET);
  await until(() => s.builds.length === 1);
  expect(s.builds).toHaveLength(1);
}

describe('inputs that moved before the first request (US3)', () => {
  it('sends nothing when the selection moved during the context read (US3.1)', async () => {
    const s = setup(B1);
    await startFirst(s);
    s.select(B2);
    s.builds[0]?.resolve(context(B1));
    await until(() => s.has('skipped: inputs changed'));
    expect(s.has('claude skipped: inputs changed #1 v1')).toBe(true);
    expect(s.claude.calls).toHaveLength(0);
    expect(
      s.has(`pending (inputs changed) v1 sha ${sha256Hex(TEXT).slice(0, 8)}`),
    ).toBe(true);
    expect(s.scheduler.stats().skipped).toBe(1);
  });

  it('decides again with the new fingerprint, cache first (US3.2)', async () => {
    const s = setup(B1);
    await startFirst(s);
    s.select(B2);
    s.builds[0]?.resolve(context(B1));
    await until(() => s.builds.length === 2);
    const pending = s.lines.findIndex((l) =>
      l.includes('pending (inputs changed)'),
    );
    const miss = s.lines.findIndex(
      (l) =>
        l.includes('cache miss') &&
        l.includes(`fp ${B2.fingerprint.slice(0, 8)}`),
    );
    expect(pending).toBeGreaterThan(-1);
    expect(miss).toBeGreaterThan(pending);
    expect(s.builds[1]?.selection).toBe(B2);
    s.builds[1]?.resolve(context(B2));
    await until(() => s.has('cache stored'));
    expect(s.claude.calls.length).toBeGreaterThan(0);
    expect(
      s.lines.some(
        (l) =>
          l.includes('cache stored') &&
          l.includes(`fp ${B2.fingerprint.slice(0, 8)}`),
      ),
    ).toBe(true);
  });

  it('starts no cooldown and stores nothing (US3.3)', async () => {
    const s = setup(B1);
    await startFirst(s);
    s.select(B2);
    s.builds[0]?.resolve(context(B1));
    await until(() => s.builds.length === 2);
    // The requeued work started at once: only the quiet period, long past, applied.
    expect(s.clock.now()).toBe(QUIET);
    expect(s.state()?.lastSettledAt).toBeUndefined();
    expect(s.has('cache stored')).toBe(false);
  });

  it('sends nothing when B’s text as read isn’t the text selected, and leaves A for the index (US3.4)', async () => {
    const s = setup(B1);
    await startFirst(s);
    s.builds[0]?.resolve(context(B1, HASH.B2));
    await until(() => s.has('skipped: inputs changed'));
    expect(s.claude.calls).toHaveLength(0);
    expect(s.has('inputs changed; left for the index')).toBe(true);
    expect(s.state()?.pending).toBeUndefined();
    expect(s.state()?.active).toBeUndefined();
    // The index catches up and reports, as card 22 has it: A is decided with B2.
    s.select(B2);
    s.scheduler.dependenciesChanged({
      changed: B_URI,
      observedAt: s.clock.now(),
      dependents: [A_URI],
    });
    expect(s.state()?.pending).toBeDefined();
    s.clock.advance(QUIET);
    await until(() => s.builds.length === 2);
    expect(s.builds[1]?.selection).toBe(B2);
  });

  it('sends the first request as soon as the context is built when nothing moved (US3.5)', async () => {
    const s = setup(B1);
    await startFirst(s);
    s.builds[0]?.resolve(context(B1));
    await until(() => s.claude.calls.length > 0);
    expect(s.claude.calls.length).toBeGreaterThan(0);
    expect(s.has('skipped: inputs changed')).toBe(false);
  });

  it('sends nothing when A itself changed during the context read', async () => {
    const s = setup(B1);
    await startFirst(s);
    s.scheduler.submit(
      snapshot(TEXT2, { version: 2, observedAt: s.clock.now() }),
    );
    s.builds[0]?.resolve(context(B1));
    await until(() => s.has('skipped: inputs changed'));
    expect(s.claude.calls).toHaveLength(0);
    // A's own edit is already pending, so nothing else is requeued.
    expect(s.has('pending (inputs changed)')).toBe(false);
    expect(s.state()?.pending?.version).toBe(2);
  });

  it('sends nothing when the detector version changed during the context read', async () => {
    const s = setup(B1);
    await startFirst(s);
    s.setVersion('claude:other');
    s.builds[0]?.resolve(context(B1));
    await until(() => s.has('skipped: inputs changed'));
    expect(s.claude.calls).toHaveLength(0);
  });

  it('hands a single-file job no guard, and it runs as before', async () => {
    const s = setup(undefined);
    s.scheduler.submit(snapshot(TEXT));
    s.clock.advance(QUIET);
    await until(() => s.has('cache stored'));
    expect(s.guards).toEqual([undefined]);
    expect(s.builds).toHaveLength(0);
    expect(s.claude.calls.length).toBeGreaterThan(0);
  });

  it('hands a one-hop job a guard that reads state only', async () => {
    const s = setup(B1);
    await startFirst(s);
    const guard = s.guards[0];
    expect(guard?.current()).toBe(true);
    const lines = s.lines.length;
    s.select(B2);
    expect(guard?.current()).toBe(false);
    s.select(B1);
    expect(guard?.current()).toBe(true);
    expect(s.lines).toHaveLength(lines);
    s.builds[0]?.resolve(context(B1));
    await until(() => s.has('cache stored'));
  });
});

describe('a failed check is never charged (US3.1, card 15)', () => {
  it('uses no attempt, releases the reservation and counts one skip', async () => {
    const clock = createFakeTimers();
    const ledger = new QuotaLedger({
      store: new MemoryQuotaStore(),
      windowId: 'w',
      clock,
      reservePerAnalysis: RESERVE_PER_ANALYSIS,
    });
    const controller = new LiveController({
      clock,
      enabled: () => true,
      trusted: () => true,
      credentialPresent: () => true,
      ledger,
    });
    const claude = createFakeClaude(SCRIPT);
    const builds: Build[] = [];
    const real = new RealDetector({
      client: controller.wrap(claude.client),
      adrsFor: () => [],
      clock,
      fileNameOf: () => 'A.java',
      buildContext: (selection) =>
        new Promise((resolve) => builds.push({ selection, resolve })),
    });
    const detector = new BackgroundDetector({
      mock: new ScriptedDetector(),
      real,
      mode: 'real',
      liveCalls: () =>
        controller.gate().open
          ? { permitted: true }
          : { permitted: false, reason: 'closed' },
      liveSession: () => controller.begin(),
    });
    let current: ContextSelection = B1;
    const lines: string[] = [];
    const scheduler = new Scheduler({
      inner: { submit: () => {}, closed: () => {} },
      detector,
      cache: new ResultCache({ store: createMemoryCacheStore(), now: () => 0 }),
      hash: sha256Hex,
      log: (line) => lines.push(line),
      clock,
      quietMs: 0,
      cooldownMs: 0,
      maxConcurrent: 2,
      admission: modeAdmission({ detector, controller }),
      selectContext: (s) => (s.fileUri === A_URI ? current : undefined),
    });
    scheduler.submit(snapshot(TEXT));
    await until(() => builds.length === 1);
    ledger.invalidate();
    expect(ledger.view().attemptsReserved).toBeGreaterThan(0);
    current = B2;
    builds[0]?.resolve(context(B1));
    await until(() => builds.length === 2);
    expect(lines.some((l) => l.includes('skipped: inputs changed'))).toBe(true);
    expect(claude.calls).toHaveLength(0);
    expect(scheduler.stats().skipped).toBe(1);
    // The requeued run holds its own reservation now; the skipped one used nothing.
    ledger.invalidate();
    expect(ledger.view()).toMatchObject({ attemptsUsed: 0, requestsUsed: 0 });
    builds[1]?.resolve(context(B2));
    await until(() => lines.some((l) => l.includes('cache stored')));
    ledger.invalidate();
    expect(ledger.view()).toMatchObject({
      attemptsUsed: 1,
      attemptsReserved: 0,
    });
    scheduler.dispose();
  });
});
