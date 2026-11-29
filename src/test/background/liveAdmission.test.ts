import {
  ResultCache,
  sha256Hex,
  type CacheIdentity,
} from '@/background/cache/resultCache';
import {
  failureFromAbort,
  type Detector,
  type DetectorInput,
  type DetectorResult,
} from '@/background/detector/detector';
import type {
  FileSnapshot,
  SnapshotSink,
} from '@/background/events/fileEvents';
import { BackgroundDetector } from '@/background/detector/backgroundDetector';
import {
  LiveController,
  modeAdmission,
} from '@/background/live/liveController';
import { LiveCallError } from '@/background/live/liveErrors';
import { USAGE_WINDOW_MS, UsageLedger } from '@/background/live/usageLedger';
import { Scheduler, type Admission } from '@/background/scheduler/scheduler';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/*
 * Card 15, contract §1: the scheduler asks an admission check before taking a call slot. Refused
 * work waits in card 11's slot queue with no timer, keeps only the latest pending content, and
 * drains in order once the admission changes. Cache answers never wait for it.
 */

const W = 'file:///w';
const SECRET = 'SECRET_BODY_15';

function snap(name: string, text: string, version = 1): FileSnapshot {
  return {
    workspaceId: W,
    fileUri: `${W}/${name}.java`,
    languageId: 'java',
    version,
    content: `class ${name} { ${SECRET} ${text} }`,
    trigger: 'edit',
    observedAt: 0,
  };
}

interface Call {
  readonly input: DetectorInput;
  readonly signal: AbortSignal;
  resolve(result: DetectorResult): void;
}

class ScriptedDetector implements Detector {
  readonly version = '1';
  readonly calls: Call[] = [];

  constructor(readonly id = 'scripted') {}

  analyse(input: DetectorInput, signal: AbortSignal): Promise<DetectorResult> {
    return new Promise((resolve) => {
      this.calls.push({ input, signal, resolve });
      signal.addEventListener(
        'abort',
        () => resolve(failureFromAbort(signal)),
        { once: true },
      );
    });
  }

  analysed(): string[] {
    return this.calls.map((c) => c.input.content);
  }
}

const OK: DetectorResult = {
  ok: true,
  output: { detectorId: 'scripted', detectorVersion: '1', findings: [] },
};

/** A hand-driven admission: closed with a reason, or open. */
class FakeAdmission implements Admission {
  reason: string | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(reason?: string) {
    this.reason = reason;
  }

  refusal(): string | undefined {
    return this.reason;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  set(reason: string | undefined): void {
    this.reason = reason;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function identityOf(s: FileSnapshot): CacheIdentity {
  return {
    workspaceId: s.workspaceId,
    fileUri: s.fileUri,
    contentHash: sha256Hex(s.content),
    detectorId: 'scripted',
    detectorVersion: '1',
  };
}

function setup(
  admission: Admission | undefined,
  options: { maxConcurrent?: number; cooldownMs?: number } = {},
) {
  const detector = new ScriptedDetector();
  const timers = createFakeTimers();
  const lines: string[] = [];
  const inner: SnapshotSink = { submit: () => {}, closed: () => {} };
  const cache = new ResultCache({
    store: createMemoryCacheStore(),
    now: () => 0,
  });
  const scheduler = new Scheduler({
    inner,
    detector,
    cache,
    hash: sha256Hex,
    log: (line) => lines.push(line),
    clock: timers,
    quietMs: 0,
    cooldownMs: options.cooldownMs ?? 0,
    maxConcurrent: options.maxConcurrent ?? 2,
    ...(admission !== undefined && { admission }),
  });
  return { scheduler, detector, cache, lines, timers };
}

describe('scheduler admission (card 15, contract §1)', () => {
  it('holds refused work in the queue with waitingFor "live", logs why, and sets no timer', () => {
    const admission = new FakeAdmission('off');
    const { scheduler, detector, lines, timers } = setup(admission);
    const a = snap('A', 'a');

    scheduler.submit(a);

    expect(detector.calls).toHaveLength(0);
    expect(scheduler.fileState(W, a.fileUri)?.waitingFor).toBe('live');
    expect(scheduler.fileState(W, a.fileUri)?.pending?.version).toBe(1);
    expect(lines.some((l) => l.includes('waiting for live (off)'))).toBe(true);
    expect(timers.pendingCount).toBe(0);
    expect(scheduler.stats().liveWaits).toBe(1);
    expect(scheduler.stats().slotWaits).toBe(0);
  });

  it('still serves a cache hit while admission is refused', async () => {
    const admission = new FakeAdmission('limit');
    const { scheduler, detector, cache, lines } = setup(admission);
    const a = snap('A', 'a');
    await cache.store(identityOf(a), OK);

    scheduler.submit(a);

    expect(detector.calls).toHaveLength(0);
    expect(lines.some((l) => l.includes(' cache hit '))).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('drains in FIFO order when admission opens, within the slot limit', () => {
    const admission = new FakeAdmission('off');
    const { scheduler, detector } = setup(admission, { maxConcurrent: 2 });
    const [a, b, c] = [snap('A', 'a'), snap('B', 'b'), snap('C', 'c')];
    scheduler.submit(a);
    scheduler.submit(b);
    scheduler.submit(c);

    admission.set(undefined);

    expect(detector.analysed()).toEqual([a.content, b.content]);
    expect(scheduler.fileState(W, c.fileUri)?.waitingFor).toBe('slot');
  });

  it('stops draining at the first refusal and keeps the rest in order', () => {
    const admission = new FakeAdmission('off');
    const { scheduler, detector } = setup(admission, { maxConcurrent: 0 });
    const [a, b] = [snap('A', 'a'), snap('B', 'b')];
    scheduler.submit(a);
    scheduler.submit(b);
    // Each start makes the next refusal true, as a usage reservation would.
    const original = detector.analyse.bind(detector);
    jest.spyOn(detector, 'analyse').mockImplementation((input, signal) => {
      admission.reason = 'limit';
      return original(input, signal);
    });

    admission.set(undefined);

    expect(detector.analysed()).toEqual([a.content]);
    expect(scheduler.fileState(W, b.fileUri)?.waitingFor).toBe('live');

    admission.set(undefined);
    expect(detector.analysed()).toEqual([a.content, b.content]);
  });

  it('runs only the latest pending content of a held file', () => {
    const admission = new FakeAdmission('off');
    const { scheduler, detector } = setup(admission);
    scheduler.submit(snap('A', 'one', 1));
    scheduler.submit(snap('A', 'two', 2));
    const latest = snap('A', 'three', 3);
    scheduler.submit(latest);

    admission.set(undefined);

    expect(detector.analysed()).toEqual([latest.content]);
  });

  it('admits everything when no admission is given', () => {
    const { scheduler, detector } = setup(undefined);
    scheduler.submit(snap('A', 'a'));
    expect(detector.calls).toHaveLength(1);
  });

  it('reports "slot", not "live", when no slot is free either', () => {
    const admission = new FakeAdmission(undefined);
    const { scheduler } = setup(admission, { maxConcurrent: 1 });
    scheduler.submit(snap('A', 'a'));
    admission.reason = 'off';
    const b = snap('B', 'b');
    scheduler.submit(b);
    expect(scheduler.fileState(W, b.fileUri)?.waitingFor).toBe('slot');
  });

  it('drops a held file on close and never starts it', () => {
    const admission = new FakeAdmission('off');
    const { scheduler, detector } = setup(admission);
    const a = snap('A', 'a');
    scheduler.submit(a);
    scheduler.closed({ workspaceId: W, fileUri: a.fileUri, observedAt: 0 });

    admission.set(undefined);

    expect(detector.calls).toHaveLength(0);
  });

  it('stops listening on dispose', () => {
    const admission = new FakeAdmission('off');
    const { scheduler } = setup(admission);
    expect(admission.listenerCount).toBe(1);
    scheduler.dispose();
    expect(admission.listenerCount).toBe(0);
  });
});

describe('Scheduler.cancelRunning (card 15)', () => {
  it('cancels running requests, caches nothing, starts a cooldown and keeps pending work', async () => {
    const { scheduler, detector, cache, lines, timers } = setup(undefined, {
      cooldownMs: 10_000,
    });
    const a = snap('A', 'a', 1);
    scheduler.submit(a);
    const next = snap('A', 'b', 2);
    scheduler.submit(next);

    scheduler.cancelRunning();
    await settle();

    expect(detector.calls[0].signal.aborted).toBe(true);
    expect(lines.some((l) => l.includes('scripted cancelled #1'))).toBe(true);
    expect(cache.lookup(identityOf(a)).hit).toBe(false);
    const state = scheduler.fileState(W, a.fileUri);
    expect(state?.active).toBeUndefined();
    expect(state?.lastSettledAt).toBe(0);
    expect(state?.pending?.version).toBe(2);
    expect(state?.waitingFor).toBe('cooldown');

    timers.advance(10_000);
    expect(detector.analysed()).toEqual([a.content, next.content]);
  });

  it('keeps accepting work after cancelling', async () => {
    const { scheduler, detector } = setup(undefined);
    scheduler.submit(snap('A', 'a'));
    scheduler.cancelRunning();
    await settle();

    scheduler.submit(snap('B', 'b'));
    expect(detector.calls).toHaveLength(2);
  });
});

/** Card 15 US1 through the real pieces: controller, background detector and scheduler. */
function liveSetup(
  options: { enabled?: boolean; mode?: 'mock' | 'real' } = {},
) {
  const world = { enabled: options.enabled ?? false };
  const timers = createFakeTimers();
  const mock = new ScriptedDetector('mock');
  const real = new ScriptedDetector('claude');
  const controller = new LiveController({
    clock: timers,
    enabled: () => world.enabled,
    trusted: () => true,
    credentialPresent: () => true,
  });
  const detector = new BackgroundDetector({
    mock,
    real,
    mode: options.mode ?? 'real',
    liveCalls: () => {
      const gate = controller.gate();
      return gate.open
        ? { permitted: true }
        : { permitted: false, reason: gate.reason ?? 'closed' };
    },
  });
  const lines: string[] = [];
  const cache = new ResultCache({
    store: createMemoryCacheStore(),
    now: () => 0,
  });
  const scheduler = new Scheduler({
    inner: { submit: () => {}, closed: () => {} },
    detector,
    cache,
    hash: sha256Hex,
    log: (line) => lines.push(line),
    clock: timers,
    quietMs: 0,
    cooldownMs: 0,
    maxConcurrent: 2,
    admission: modeAdmission({ detector, controller }),
  });
  /** What the composition root's commands do. */
  const enable = (): void => {
    world.enabled = true;
    controller.changed();
  };
  const disable = (): void => {
    world.enabled = false;
    controller.changed();
    scheduler.cancelRunning();
  };
  return {
    world,
    controller,
    detector,
    mock,
    real,
    scheduler,
    cache,
    lines,
    enable,
    disable,
  };
}

const twenty = (): FileSnapshot[] =>
  Array.from({ length: 20 }, (_, i) => snap(`F${i}`, `f${i}`));

describe('US1: live analysis is off until enabled (card 15)', () => {
  it('makes no real call for 20 open files while off (SC-001)', () => {
    const { scheduler, real, lines } = liveSetup();
    twenty().forEach((s) => scheduler.submit(s));

    expect(real.calls).toHaveLength(0);
    expect(scheduler.pendingCount()).toBe(20);
    expect(
      lines.filter((l) => l.includes('waiting for live (live analysis off)')),
    ).toHaveLength(20);
  });

  it('drains the waiting files under the normal rules once enabled, 2 at a time', () => {
    const { scheduler, real, enable } = liveSetup();
    const files = twenty();
    files.forEach((s) => scheduler.submit(s));

    enable();

    expect(real.analysed()).toEqual([files[0].content, files[1].content]);
    expect(scheduler.running()).toBe(2);
  });

  it('cancels a running analysis on disable and caches nothing', async () => {
    const { scheduler, real, cache, enable, disable } = liveSetup();
    enable();
    const a = snap('A', 'a');
    scheduler.submit(a);
    expect(real.calls).toHaveLength(1);

    disable();
    await settle();

    expect(real.calls[0].signal.aborted).toBe(true);
    expect(
      cache.lookup({
        ...identityOf(a),
        detectorId: 'technicalcredit',
        detectorVersion: 'claude:1',
      }).hit,
    ).toBe(false);
    const b = snap('B', 'b');
    scheduler.submit(b);
    expect(real.calls).toHaveLength(1);
    expect(scheduler.fileState(W, b.fileUri)?.waitingFor).toBe('live');
  });

  it('never holds mock-mode work, and drains held work on a switch to mock', () => {
    const mockMode = liveSetup({ mode: 'mock' });
    mockMode.scheduler.submit(snap('A', 'a'));
    expect(mockMode.mock.calls).toHaveLength(1);

    const realMode = liveSetup();
    realMode.scheduler.submit(snap('B', 'b'));
    expect(realMode.mock.calls).toHaveLength(0);
    realMode.detector.setMode('mock');
    // The switch is a version change; the held work drains as mock work.
    expect(realMode.mock.calls).toHaveLength(1);
  });
});

/** Sends `requests` through the client for each analysis, as the real detector's types would. */
class RequestingDetector implements Detector {
  readonly id = 'claude';
  readonly version = '1';
  readonly analysed: string[] = [];
  running = 0;
  maxRunning = 0;

  constructor(
    private readonly client: (
      s: string,
      u: string,
      signal: AbortSignal,
    ) => Promise<unknown>,
    private readonly requests = 8,
  ) {}

  async analyse(
    input: DetectorInput,
    signal: AbortSignal,
  ): Promise<DetectorResult> {
    this.analysed.push(input.content);
    this.running++;
    this.maxRunning = Math.max(this.maxRunning, this.running);
    try {
      await Promise.all(
        Array.from({ length: this.requests }, (_, i) =>
          this.client('s', `${i}`, signal),
        ),
      );
      return {
        ok: true,
        output: {
          detectorId: this.id,
          detectorVersion: this.version,
          findings: [],
        },
      };
    } catch (error) {
      return { ok: false, failure: { kind: 'failed', message: String(error) } };
    } finally {
      this.running--;
    }
  }
}

function usageSetup(alreadyUsed = 0) {
  const timers = createFakeTimers();
  const store = createMemoryCacheStore();
  const ledger = new UsageLedger({ store, windowId: 'w', clock: timers });
  for (let i = 0; i < alreadyUsed; i++) {
    ledger.record();
  }
  const controller = new LiveController({
    clock: timers,
    enabled: () => true,
    trusted: () => true,
    credentialPresent: () => true,
    ledger,
  });
  let sent = 0;
  const client = controller.wrap(() => {
    sent++;
    return Promise.resolve({});
  });
  const real = new RequestingDetector(client);
  const detector = new BackgroundDetector({
    mock: new ScriptedDetector('mock'),
    real,
    mode: 'real',
    liveCalls: () =>
      controller.gate().open
        ? { permitted: true }
        : { permitted: false, reason: 'closed' },
    liveSession: () => controller.begin(),
  });
  const cache = new ResultCache({
    store: createMemoryCacheStore(),
    now: () => 0,
  });
  const lines: string[] = [];
  const scheduler = new Scheduler({
    inner: { submit: () => {}, closed: () => {} },
    detector,
    cache,
    hash: sha256Hex,
    log: (line) => lines.push(line),
    clock: timers,
    quietMs: 0,
    cooldownMs: 0,
    maxConcurrent: 2,
    admission: modeAdmission({ detector, controller }),
  });
  return {
    timers,
    ledger,
    controller,
    real,
    scheduler,
    cache,
    lines,
    sent: () => sent,
  };
}

/** Lets settlements chain through, however many there are. */
async function settleAll(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await settle();
  }
}

describe('US3: workspace-wide usage stays bounded (card 15)', () => {
  it('runs at most 2 at once and never exceeds 400 requests with 20 files (SC-002)', async () => {
    const { scheduler, real, sent, ledger } = usageSetup(300);
    twenty().forEach((s) => scheduler.submit(s));
    await settleAll();

    expect(real.maxRunning).toBeLessThanOrEqual(2);
    // 300 used: each analysis needs 48 free, so analyses stop once used + 48 > 400.
    expect(sent()).toBeLessThanOrEqual(100);
    expect(ledger.used()).toBeLessThanOrEqual(400);
    expect(ledger.used() + 48).toBeGreaterThan(400);
    expect(scheduler.pendingCount()).toBe(20 - real.analysed.length);
  });

  it('serves cache hits while the limit holds', async () => {
    const { scheduler, cache, lines } = usageSetup(400);
    const a = snap('A', 'a');
    await cache.store(
      {
        ...identityOf(a),
        detectorId: 'technicalcredit',
        detectorVersion: 'claude:1',
      },
      {
        ok: true,
        output: {
          detectorId: 'technicalcredit',
          detectorVersion: 'claude:1',
          findings: [],
        },
      },
    );
    scheduler.submit(a);
    expect(lines.some((l) => l.includes(' cache hit '))).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it("resumes after entries age out, with only each file's latest content", async () => {
    const { scheduler, real, timers } = usageSetup(400);
    scheduler.submit(snap('A', 'old', 1));
    const latest = snap('A', 'new', 2);
    scheduler.submit(latest);
    expect(real.analysed).toHaveLength(0);

    timers.advance(USAGE_WINDOW_MS);
    await settleAll();

    expect(real.analysed).toEqual([latest.content]);
  });

  it('adds no request for repeated or unchanged events', async () => {
    const { scheduler, sent } = usageSetup(0);
    const a = snap('A', 'a');
    scheduler.submit(a);
    await settleAll();
    const after = sent();
    scheduler.submit({ ...a, trigger: 'save' });
    scheduler.submit({ ...a, trigger: 'activate' });
    await settleAll();
    expect(sent()).toBe(after);
  });
});

describe('US5: failures fail safely through the scheduler (card 15)', () => {
  function failingSetup(failFirst: unknown) {
    const timers = createFakeTimers();
    const ledger = new UsageLedger({
      store: createMemoryCacheStore(),
      windowId: 'w',
      clock: timers,
    });
    const controller = new LiveController({
      clock: timers,
      enabled: () => true,
      trusted: () => true,
      credentialPresent: () => true,
      ledger,
    });
    const failures: unknown[] = [failFirst];
    let sent = 0;
    const client = controller.wrap(() => {
      sent++;
      const failure = failures.shift();
      return failure === undefined
        ? Promise.resolve({})
        : Promise.reject(failure);
    });
    const real = new RequestingDetector(client, 1);
    const detector = new BackgroundDetector({
      mock: new ScriptedDetector('mock'),
      real,
      mode: 'real',
      liveCalls: () =>
        controller.gate().open
          ? { permitted: true }
          : { permitted: false, reason: 'closed' },
      liveSession: () => controller.begin(),
    });
    const cache = new ResultCache({
      store: createMemoryCacheStore(),
      now: () => 0,
    });
    const lines: string[] = [];
    const scheduler = new Scheduler({
      inner: { submit: () => {}, closed: () => {} },
      detector,
      cache,
      hash: sha256Hex,
      log: (line) => lines.push(line),
      clock: timers,
      quietMs: 0,
      cooldownMs: 0,
      maxConcurrent: 1,
      admission: modeAdmission({ detector, controller }),
    });
    return { timers, ledger, real, scheduler, cache, lines, sent: () => sent };
  }

  it('fails the rate-limited file uncached, pauses the rest, then resumes them', async () => {
    const { scheduler, real, timers, lines, sent, ledger } = failingSetup(
      new LiveCallError('rate-limit', '429', 5_000),
    );
    const [a, b] = [snap('A', 'a'), snap('B', 'b')];
    scheduler.submit(a);
    scheduler.submit(b);
    await settleAll();

    expect(real.analysed).toEqual([a.content]);
    expect(
      lines.some(
        (l) =>
          l.includes('claude failed') || l.includes('technicalcredit failed'),
      ),
    ).toBe(true);
    expect(lines.some((l) => l.includes('cache stored'))).toBe(false);
    // B queued for a slot while A ran; now a slot is free and the pause holds it.
    expect(scheduler.fileState(W, b.fileUri)?.waitingFor).toBe('live');
    expect(sent()).toBe(1);
    expect(ledger.used()).toBe(1);

    timers.advance(5_000);
    await settleAll();

    expect(real.analysed).toEqual([a.content, b.content]);
    // A is not retried without a new change.
    expect(real.analysed.filter((c) => c === a.content)).toHaveLength(1);
  });

  it('counts every request sent, the failed one included', async () => {
    const { scheduler, sent, ledger } = failingSetup(
      new LiveCallError('other', '500'),
    );
    scheduler.submit(snap('A', 'a'));
    await settleAll();
    expect(sent()).toBe(1);
    expect(ledger.used()).toBe(1);
  });
});
