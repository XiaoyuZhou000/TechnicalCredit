import {
  ResultCache,
  sha256Hex,
  type CacheStore,
} from '@/background/cache/resultCache';
import {
  failureFromAbort,
  type Detector,
  type DetectorInput,
  type DetectorResult,
} from '@/background/detector/detector';
import type { FileSnapshot } from '@/background/events/fileEvents';
import {
  Scheduler,
  type DeliveredResult,
  type SettledRequest,
} from '@/background/scheduler/scheduler';
import type {
  AnalysisScope,
  ContextSelection,
} from '@/context/dependencyContext/types';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';

/**
 * Card 20 US4: the scheduler's one-hop rule (research R7). A selection at the cache decision
 * bypasses the cache, travels into the started call, and its result is delivered but never
 * stored. Without one, every earlier rule holds. Fake clock, scripted detector, in-memory store.
 */

const W = 'file:///w';
const A_URI = 'file:///w/app/A.java';
const B_URI = 'file:///w/app/B.java';

function snapshot(
  uri: string,
  content: string,
  overrides: Partial<FileSnapshot> = {},
): FileSnapshot {
  return {
    workspaceId: W,
    fileUri: uri,
    languageId: 'java',
    version: 1,
    content,
    trigger: 'edit',
    observedAt: 0,
    ...overrides,
  };
}

function selection(uri: string): ContextSelection {
  return {
    candidates: [
      {
        uri,
        contentHash: 'b'.repeat(64),
        workspaceId: W,
        firstImportLine: 2,
      },
    ],
    omitted: {},
    indexIncomplete: false,
    scope: 'oneHopImports',
    fingerprint: sha256Hex(`selection ${uri}`),
  };
}

interface Call {
  readonly input: DetectorInput;
  resolve(result: DetectorResult): void;
}

class ScriptedDetector implements Detector {
  readonly id = 'scripted';
  readonly version = '1';
  readonly calls: Call[] = [];

  analyse(input: DetectorInput, signal: AbortSignal): Promise<DetectorResult> {
    return new Promise((resolve) => {
      this.calls.push({ input, resolve });
      signal.addEventListener(
        'abort',
        () => resolve(failureFromAbort(signal)),
        { once: true },
      );
    });
  }
}

const OK: DetectorResult = {
  ok: true,
  output: { detectorId: 'scripted', detectorVersion: '1', findings: [] },
};

/** Counts every store access, so a test can prove the cache was never consulted. */
function countingStore(): CacheStore & { gets: number; updates: number } {
  const inner = createMemoryCacheStore();
  const store = {
    gets: 0,
    updates: 0,
    get: (key: string) => {
      store.gets++;
      return inner.get(key);
    },
    update: (key: string, value: unknown) => {
      store.updates++;
      return inner.update(key, value);
    },
  };
  return store;
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function setup(
  select: (fileUri: string) => ContextSelection | undefined,
  options: {
    readonly maxConcurrent?: number;
    readonly cooldownMs?: number;
  } = {},
) {
  const detector = new ScriptedDetector();
  const store = countingStore();
  const clock = createFakeTimers();
  const lines: string[] = [];
  const events: SettledRequest[] = [];
  const deliveries: DeliveredResult[] = [];
  const scheduler = new Scheduler({
    inner: { submit: () => {}, closed: () => {} },
    detector,
    cache: new ResultCache({ store, now: () => 0 }),
    hash: sha256Hex,
    log: (line) => lines.push(line),
    clock,
    quietMs: 0,
    cooldownMs: options.cooldownMs ?? 0,
    maxConcurrent: options.maxConcurrent ?? 0,
    onSettled: (event) => events.push(event),
    onDelivery: (delivery) => deliveries.push(delivery),
    selectContext: ({ fileUri }) => select(fileUri),
  });
  return { scheduler, detector, store, clock, lines, events, deliveries };
}

describe('the one-hop cache rule (US4)', () => {
  // Card 21 replaced MFTC-20's interim rule: an analysis with context is now looked up and
  // stored under its fingerprint, rather than bypassing the cache.
  it('looks up and stores an analysis with context under its fingerprint, and delivers it marked (card 21)', async () => {
    const S = selection(B_URI);
    const { scheduler, detector, store, lines, events, deliveries } = setup(
      (uri) => (uri === A_URI ? S : undefined),
    );
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    expect(detector.calls).toHaveLength(1);
    expect(detector.calls[0]?.input.dependencies).toBe(S);
    detector.calls[0]?.resolve(OK);
    await settle();

    expect(store.gets).toBeGreaterThan(0);
    expect(store.updates).toBeGreaterThan(0);
    expect(lines.some((l) => l.includes('cache bypass'))).toBe(false);
    expect(lines.some((l) => l.includes('not stored'))).toBe(false);
    expect(
      lines.some(
        (l) =>
          l.includes(`cache miss (absent) v1 sha`) &&
          l.includes(` deps=1 fp ${S.fingerprint.slice(0, 8)} `),
      ),
    ).toBe(true);
    expect(events[0]).toMatchObject({ stored: true, eligible: true });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.withContext).toBe(true);
  });

  it('uses the selection from the decision that starts the call', async () => {
    const first = selection('file:///w/first/X.java');
    const second = selection('file:///w/second/Y.java');
    let current = first;
    const { scheduler, detector } = setup(
      (uri) => (uri === A_URI ? current : undefined),
      { maxConcurrent: 1 },
    );
    // B takes the only slot, so A misses, queues, and is decided again when the slot frees.
    scheduler.submit(snapshot(B_URI, 'class B {}'));
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    expect(detector.calls).toHaveLength(1);
    current = second;
    detector.calls[0]?.resolve(OK);
    await settle();

    expect(detector.calls).toHaveLength(2);
    expect(detector.calls[1]?.input.fileUri).toBe(A_URI);
    expect(detector.calls[1]?.input.dependencies).toBe(second);
  });

  it('keeps the cache exactly as before when there is no selection, including a hit on reopen', async () => {
    const { scheduler, detector, store, lines, deliveries } = setup(
      () => undefined,
    );
    const A = snapshot(A_URI, 'class A {}');
    scheduler.submit(A);
    expect(detector.calls[0]?.input.dependencies).toBeUndefined();
    detector.calls[0]?.resolve(OK);
    await settle();
    expect(store.updates).toBeGreaterThan(0);
    expect(lines.some((l) => l.includes('cache stored 0 findings'))).toBe(true);

    scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 1 });
    scheduler.submit({ ...A, version: 2, trigger: 'open', observedAt: 2 });
    await settle();
    expect(detector.calls).toHaveLength(1);
    expect(lines.some((l) => l.includes('cache hit 0 findings'))).toBe(true);
    expect(deliveries.every((d) => d.withContext === undefined)).toBe(true);
  });

  it('starts nothing and sets no timer when the scope changes with no file event', async () => {
    let scope: AnalysisScope = 'currentFile';
    const { scheduler, detector, clock } = setup((uri) =>
      scope === 'oneHopImports' && uri === A_URI ? selection(B_URI) : undefined,
    );
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    detector.calls[0]?.resolve(OK);
    await settle();
    const timers = clock.pendingCount;

    scope = 'oneHopImports';
    clock.advance(60_000);
    await settle();
    expect(detector.calls).toHaveLength(1);
    expect(clock.pendingCount).toBe(timers);
  });

  it('starts nothing for a repeat under one-hop scope', async () => {
    const { scheduler, detector } = setup((uri) =>
      uri === A_URI ? selection(B_URI) : undefined,
    );
    const A = snapshot(A_URI, 'class A {}');
    scheduler.submit(A);
    detector.calls[0]?.resolve(OK);
    await settle();
    scheduler.submit({ ...A, trigger: 'save', observedAt: 1 });
    await settle();
    expect(detector.calls).toHaveLength(1);
  });

  it('applies the new scope at the next eligible analysis (US4.6)', async () => {
    let scope: AnalysisScope = 'currentFile';
    const { scheduler, detector } = setup((uri) =>
      scope === 'oneHopImports' && uri === A_URI ? selection(B_URI) : undefined,
    );
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    expect(detector.calls[0]?.input.dependencies).toBeUndefined();
    detector.calls[0]?.resolve(OK);
    await settle();

    scope = 'oneHopImports';
    scheduler.submit(
      snapshot(A_URI, 'class A { int x; }', { version: 2, observedAt: 1 }),
    );
    expect(detector.calls[1]?.input.dependencies).toEqual(selection(B_URI));
  });
});
