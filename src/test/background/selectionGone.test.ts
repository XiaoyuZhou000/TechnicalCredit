import { ResultCache, sha256Hex } from '@/background/cache/resultCache';
import type { AnalysisGuard } from '@/background/detector/detector';
import { RealDetector } from '@/background/detector/realDetector';
import {
  Scheduler,
  type ContextStatus,
  type DeliveredResult,
} from '@/background/scheduler/scheduler';
import type {
  ContextSelection,
  DependencyContext,
} from '@/context/dependencyContext/types';
import { createFakeTimers } from '@/test/background/fakeTimers';
import {
  A_URI,
  B_URI,
  C_URI,
  HASH,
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
} from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 25 US3 (FR-013 to FR-016): a one-hop job whose selection disappeared before its first
 * request sends nothing, is never charged, stores nothing, starts no cooldown, and A's latest
 * content is decided again under the mode that applies now. The real detector over a fake Claude
 * client, with a context build the test releases, as in card 23's `preRequestCheck.test.ts`.
 */

beforeAll(() => {
  initParser();
});

const TEXT =
  'package app;\n\nimport domain.B;\n\npublic class A {\n  B b;\n}\n';
const SHA = sha256Hex(TEXT).slice(0, 8);
const B1 = selectionFor(TEXT, [[B_URI, HASH.B1]]);
const B2 = selectionFor(TEXT, [[B_URI, HASH.B2]]);
const QUIET = 3000;
const COOLDOWN = 10_000;
const SCRIPT = { abstraction: answer(candidate('abstraction')) };

/** What the builder returns for `selection`: one summary per candidate, read as selected. */
function context(selection: ContextSelection): DependencyContext {
  const read = selection.candidates.map((c) => ({
    uri: c.uri,
    contentHash: c.contentHash,
  }));
  return {
    summaries: read.map((r) => ({
      ...r,
      path: 'domain/B.java',
      lines: ['public class B {}'],
      droppedMembers: 0,
    })),
    omitted: {},
    partial: false,
    chars: 17,
    changed: 0,
    unreadable: 0,
    read,
  };
}

interface Build {
  readonly selection: ContextSelection;
  resolve(built: DependencyContext | undefined): void;
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!done() && Date.now() < deadline) {
    await settle();
  }
}

function setup(
  initial: ContextSelection | undefined,
  initialStatus: ContextStatus,
) {
  const clock = createFakeTimers();
  const claude = createFakeClaude(SCRIPT);
  const builds: Build[] = [];
  const guards: (AnalysisGuard | undefined)[] = [];
  const real = new RealDetector({
    client: claude.client,
    adrsFor: () => [],
    clock,
    fileNameOf: () => 'A.java',
    buildContext: (selection) =>
      new Promise((resolve) => builds.push({ selection, resolve })),
  });
  let selection = initial;
  let status = initialStatus;
  const lines: string[] = [];
  const deliveries: DeliveredResult[] = [];
  // The requeued run starts at once, so what the skipped run did is read as the skip is logged.
  let atSkip:
    | {
        readonly calls: number;
        readonly stored: number;
        readonly deliveries: number;
        readonly lastSettledAt?: number;
      }
    | undefined;
  const scheduler: Scheduler = new Scheduler({
    inner: { submit: () => {}, closed: () => {} },
    detector: {
      id: real.id,
      version: real.version,
      analyse: (input, signal, guard) => {
        guards.push(guard);
        return real.analyse(input, signal, guard);
      },
    },
    cache: new ResultCache({
      store: createMemoryCacheStore(),
      now: () => clock.now(),
    }),
    hash: sha256Hex,
    log: (line) => {
      lines.push(line);
      if (line.includes('skipped: inputs changed') && atSkip === undefined) {
        const settledAt = scheduler.fileState(W, A_URI)?.lastSettledAt;
        atSkip = {
          calls: claude.calls.length,
          stored: lines.filter((l) => l.includes('cache stored')).length,
          deliveries: deliveries.length,
          ...(settledAt !== undefined && { lastSettledAt: settledAt }),
        };
      }
    },
    clock,
    quietMs: QUIET,
    cooldownMs: COOLDOWN,
    maxConcurrent: 2,
    onDelivery: (d) => deliveries.push(d),
    selectContext: (s) => (s.fileUri === A_URI ? selection : undefined),
    contextStatus: (s) => (s.fileUri === A_URI ? status : 'off'),
  });
  return {
    clock,
    claude,
    builds,
    guards,
    lines,
    deliveries,
    scheduler,
    atSkip: () => atSkip,
    /** The scope switched to current file only: no selection, no context. */
    scopeOff() {
      selection = undefined;
      status = 'off';
    },
    /** One-hop still on, but A's only import no longer resolves. */
    importGone() {
      selection = undefined;
      status = 'on';
    },
    set(next: ContextSelection | undefined, nextStatus: ContextStatus) {
      selection = next;
      status = nextStatus;
    },
    has: (text: string) => lines.some((l) => l.includes(text)),
    state: () => scheduler.fileState(W, A_URI),
  };
}

type Setup = ReturnType<typeof setup>;

/** Opens A and lets its first one-hop run reach the context build. */
async function holdFirst(s: Setup) {
  s.scheduler.submit(snapshot(TEXT));
  s.clock.advance(QUIET);
  await until(() => s.builds.length === 1);
  expect(s.builds).toHaveLength(1);
}

/** Releases the held build with the context it was asked for, and waits for the skip. */
async function release(s: Setup) {
  const held = s.builds[0];
  held?.resolve(context(held.selection));
  await until(() => s.has('skipped: inputs changed'));
}

describe('a selection that disappears before the first request sends nothing (US3.1, US3.2)', () => {
  it.each<[string, (s: Setup) => void]>([
    ['the scope switches to current file only', (s) => s.scopeOff()],
    ['the only import becomes unresolvable', (s) => s.importGone()],
  ])('when %s', async (_, disappear) => {
    const s = setup(B1, 'on');
    await holdFirst(s);
    disappear(s);
    await release(s);
    expect(s.has('claude skipped: inputs changed #1 v1')).toBe(true);
    // Nothing sent, stored or delivered by the skipped run, and no cooldown started.
    expect(s.atSkip()).toEqual({ calls: 0, stored: 0, deliveries: 0 });
    expect(s.has(`pending (selection gone) v1 sha ${SHA}`)).toBe(true);
    expect(s.has('pending (inputs changed)')).toBe(false);
    expect(s.scheduler.stats().skipped).toBe(1);
    expect(s.deliveries.filter((d) => d.withContext === true)).toEqual([]);
  });
});

describe('A is decided again under the mode that applies now (US3.3, US3.6)', () => {
  it('runs one single-file analysis after a scope switch', async () => {
    const s = setup(B1, 'on');
    await holdFirst(s);
    s.scopeOff();
    await release(s);
    await until(() => s.deliveries.length === 1);
    expect(s.builds).toHaveLength(1);
    expect(s.claude.calls.length).toBeGreaterThan(0);
    expect(s.deliveries[0]).toMatchObject({
      source: 'detector',
      mode: 'single-file',
    });
    expect(s.deliveries[0]?.withContext).toBeUndefined();
  });

  it('runs one single-file (no usable imports) analysis when the import became unresolvable', async () => {
    const s = setup(B1, 'on');
    await holdFirst(s);
    s.importGone();
    await release(s);
    await until(() => s.deliveries.length === 1);
    expect(s.deliveries[0]?.mode).toBe('single-file-no-imports');
  });

  it('answers from the cache when A’s single-file result is stored', async () => {
    const s = setup(undefined, 'off');
    s.scheduler.submit(snapshot(TEXT));
    s.clock.advance(QUIET);
    await until(() => s.has('cache stored'));
    const calls = s.claude.calls.length;
    expect(s.deliveries.at(-1)?.mode).toBe('single-file');

    // One-hop on; A is reopened with the same text, so it is decided with B1 and held.
    s.set(B1, 'on');
    s.scheduler.closed({
      workspaceId: W,
      fileUri: A_URI,
      observedAt: s.clock.now(),
    });
    s.scheduler.submit(
      snapshot(TEXT, {
        version: 2,
        trigger: 'open',
        observedAt: s.clock.now(),
      }),
    );
    s.clock.advance(COOLDOWN + QUIET);
    await until(() => s.builds.length === 1);
    s.scopeOff();
    await release(s);
    await until(() => s.deliveries.at(-1)?.source === 'cache');
    expect(s.claude.calls).toHaveLength(calls);
    expect(s.deliveries.at(-1)?.mode).toBe('single-file');
  });

  it('decides A at most once more for the same content', async () => {
    const s = setup(B1, 'on');
    await holdFirst(s);
    s.importGone();
    await release(s);
    await until(() => s.deliveries.length === 1);
    s.clock.advance(10 * (COOLDOWN + QUIET));
    for (let round = 0; round < 200; round++) {
      await settle();
    }
    expect(s.scheduler.stats().started).toBe(2);
    expect(s.scheduler.stats().skipped).toBe(1);
    expect(
      s.lines.filter((l) => l.includes('pending (selection gone)')),
    ).toHaveLength(1);
  });
});

describe('what the check leaves as it was (US3.4, US3.5, FR-015, FR-016)', () => {
  it('sends a single-file job unchanged after the scope widens', async () => {
    const s = setup(undefined, 'off');
    s.scheduler.submit(snapshot(TEXT));
    s.clock.advance(QUIET);
    s.set(B1, 'on');
    await until(() => s.has('cache stored'));
    expect(s.guards).toEqual([undefined]);
    expect(s.builds).toHaveLength(0);
    expect(s.has('skipped')).toBe(false);
    expect(s.deliveries.at(-1)?.mode).toBe('single-file');
  });

  it('still treats a selection that shrank as moved, not gone', async () => {
    const both = selectionFor(TEXT, [
      [B_URI, HASH.B1],
      [C_URI, HASH.C1],
    ]);
    const s = setup(both, 'on');
    await holdFirst(s);
    s.set(B1, 'on');
    await release(s);
    expect(s.has(`pending (inputs changed) v1 sha ${SHA}`)).toBe(true);
    expect(s.has('pending (selection gone)')).toBe(false);
  });

  it('still treats a selection that moved as moved', async () => {
    const s = setup(B1, 'on');
    await holdFirst(s);
    s.set(B2, 'on');
    await release(s);
    expect(s.has('pending (inputs changed)')).toBe(true);
    expect(s.has('pending (selection gone)')).toBe(false);
  });

  it('sends the request while the index is behind for A’s content, as before, with no loop', async () => {
    const s = setup(B1, 'on');
    await holdFirst(s);
    s.set(undefined, 'index-behind');
    const held = s.builds[0];
    held?.resolve(context(B1));
    await until(() => s.has('cache stored'));
    expect(s.claude.calls.length).toBeGreaterThan(0);
    expect(s.has('skipped')).toBe(false);
    expect(s.scheduler.stats().started).toBe(1);
  });

  it('answers the guard from state alone', async () => {
    const s = setup(B1, 'on');
    await holdFirst(s);
    const guard = s.guards[0];
    const lines = s.lines.length;
    expect(guard?.current()).toBe(true);
    s.scopeOff();
    expect(guard?.current()).toBe(false);
    s.set(undefined, 'index-behind');
    expect(guard?.current()).toBe(true);
    s.importGone();
    expect(guard?.current()).toBe(false);
    s.set(B1, 'on');
    expect(guard?.current()).toBe(true);
    expect(s.lines).toHaveLength(lines);
    s.builds[0]?.resolve(context(B1));
    await until(() => s.has('cache stored'));
  });
});

describe('dependency-triggered work (card 23 counters)', () => {
  it('counts a skip of dependency-triggered work as rechecked and requeues it flagged', async () => {
    const s = setup(B1, 'on');
    await holdFirst(s);
    s.builds[0]?.resolve(context(B1));
    await until(() => s.has('cache stored'));

    // B changes: A is made pending by the dependency change and held at its build.
    s.set(B2, 'on');
    s.scheduler.dependenciesChanged({
      changed: B_URI,
      observedAt: s.clock.now(),
      dependents: [A_URI],
    });
    s.clock.advance(COOLDOWN + QUIET);
    await until(() => s.builds.length === 2);
    s.importGone();
    const held = s.builds[1];
    held?.resolve(context(B2));
    await until(() => s.has('pending (selection gone)'));
    expect(s.scheduler.dependencyStats().rechecked).toBe(1);
    expect(s.scheduler.dependencyStats().queued).toBe(2);
  });
});
