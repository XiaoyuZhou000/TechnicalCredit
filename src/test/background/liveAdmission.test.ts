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
  RESERVE_PER_ANALYSIS,
} from '@/background/live/liveController';
import { LiveCallError } from '@/background/live/liveErrors';
import { QuotaLedger, USAGE_WINDOW_MS } from '@/background/live/quotaLedger';
import { MemoryQuotaStore } from '@/background/live/quotaStore';
import { Scheduler, type Admission } from '@/background/scheduler/scheduler';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/*
 * Card 15 (ARCHITECTURE.md, scheduler rule 11 and "Live usage controls (card 15)"): the scheduler
 * asks an admission check before taking a call slot. Refused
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

describe('scheduler admission (card 15, scheduler rule 11)', () => {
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

describe('keeping content the live gate stopped (card 15, scheduler rule 11)', () => {
  const skippedLive: DetectorResult = {
    ok: false,
    failure: { kind: 'skipped', reason: 'live-disabled' },
  };
  const interrupted: DetectorResult = {
    ok: false,
    failure: { kind: 'failed', message: '429', gateClosed: true },
  };
  const failed: DetectorResult = {
    ok: false,
    failure: { kind: 'failed', message: 'boom' },
  };

  /** Starts A with the gate open, then closes it before A settles with `result`. */
  async function runThenClose(result: DetectorResult) {
    const admission = new FakeAdmission(undefined);
    const run = setup(admission);
    const a = snap('A', 'a');
    run.scheduler.submit(a);
    admission.reason = 'rate limited';
    run.detector.calls[0].resolve(result);
    await settle();
    return { ...run, admission, a };
  }

  it('keeps the content of a live-disabled skip and runs it when the gate reopens', async () => {
    const { scheduler, detector, admission, a } =
      await runThenClose(skippedLive);
    expect(scheduler.fileState(W, a.fileUri)?.waitingFor).toBe('live');
    admission.set(undefined);
    expect(detector.analysed()).toEqual([a.content, a.content]);
  });

  it('retries an interrupted run once when the gate reopens', async () => {
    const { scheduler, detector, admission, a, lines } =
      await runThenClose(interrupted);
    expect(
      lines.some((l) => l.includes('pending kept for one retry (live closed)')),
    ).toBe(true);
    expect(scheduler.fileState(W, a.fileUri)?.waitingFor).toBe('live');
    admission.set(undefined);
    expect(detector.calls).toHaveLength(2);
  });

  it('does not loop: a retry interrupted again waits for an edit or an explicit re-arm', async () => {
    const { scheduler, detector, admission, a } =
      await runThenClose(interrupted);
    admission.set(undefined);
    admission.reason = 'rate limited';
    detector.calls[1].resolve(interrupted);
    await settle();

    expect(scheduler.fileState(W, a.fileUri)).toMatchObject({
      interrupted: { version: 1 },
    });
    expect(scheduler.fileState(W, a.fileUri)?.pending).toBeUndefined();
    admission.set(undefined);
    expect(detector.calls).toHaveLength(2);

    scheduler.requeueInterrupted();
    expect(detector.calls).toHaveLength(3);
  });

  it('lets a new edit replace interrupted content', async () => {
    const { scheduler, detector, admission } = await runThenClose(interrupted);
    admission.set(undefined);
    admission.reason = 'rate limited';
    detector.calls[1].resolve(interrupted);
    await settle();
    admission.reason = undefined;

    const edited = snap('A', 'edited', 2);
    scheduler.submit(edited);

    expect(scheduler.fileState(W, edited.fileUri)?.interrupted).toBeUndefined();
    expect(detector.analysed()[2]).toBe(edited.content);
  });

  it('never keeps an ordinary failure', async () => {
    const { scheduler, detector, admission, a } = await runThenClose(failed);
    expect(scheduler.fileState(W, a.fileUri)?.pending).toBeUndefined();
    admission.set(undefined);
    expect(detector.calls).toHaveLength(1);
  });

  it('runs newer pending content instead of the interrupted content', async () => {
    const admission = new FakeAdmission(undefined);
    const { scheduler, detector } = setup(admission);
    scheduler.submit(snap('A', 'a', 1));
    const newer = snap('A', 'b', 2);
    scheduler.submit(newer);
    detector.calls[0].resolve(interrupted);
    await settle();
    expect(detector.analysed()).toEqual([
      snap('A', 'a', 1).content,
      newer.content,
    ]);
  });

  it('drops kept content when the file closes', async () => {
    const { scheduler, detector, admission, a } =
      await runThenClose(interrupted);
    scheduler.closed({ workspaceId: W, fileUri: a.fileUri, observedAt: 0 });
    admission.set(undefined);
    scheduler.requeueInterrupted();
    expect(detector.calls).toHaveLength(1);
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
    liveSession: () => controller.begin(),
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
    controller.enable();
    scheduler.requeueInterrupted();
    world.enabled = true;
  };
  const disable = (): void => {
    controller.disable();
    detector.cancelLive();
    world.enabled = false;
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
    timers,
  };
}

const twenty = (): FileSnapshot[] =>
  Array.from({ length: 20 }, (_, i) => snap(`F${i}`, `f${i}`));

/** Lets settlements chain through, however many there are. */
async function settleAll(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await settle();
  }
}

describe('live analysis is off until enabled (card 15)', () => {
  it('makes no real call for 20 open files while off', async () => {
    const { scheduler, real, lines } = liveSetup();
    twenty().forEach((s) => scheduler.submit(s));
    await settleAll();
    expect(real.calls).toHaveLength(0);
    expect(scheduler.pendingCount()).toBe(20);
    expect(
      lines.filter((l) => l.includes('waiting for live (live analysis off)')),
    ).toHaveLength(20);
  });

  it('drains the waiting files under the normal rules once enabled, 2 at a time', async () => {
    const { scheduler, real, enable } = liveSetup();
    const files = twenty();
    files.forEach((s) => scheduler.submit(s));
    enable();
    await settleAll();
    expect(real.analysed()).toEqual([files[0].content, files[1].content]);
    expect(scheduler.running()).toBe(2);
  });

  it('cancels a running real analysis on disable, caches nothing, and retries it once on enable', async () => {
    const { scheduler, real, cache, enable, disable } = liveSetup({
      enabled: true,
    });
    const a = snap('A', 'a');
    scheduler.submit(a);
    await settleAll();
    expect(real.calls).toHaveLength(1);

    disable();
    await settleAll();

    expect(real.calls[0].signal.aborted).toBe(true);
    const identity = {
      ...identityOf(a),
      detectorId: 'technicalcredit',
      detectorVersion: 'claude:1',
    };
    expect(cache.lookup(identity).hit).toBe(false);
    expect(scheduler.fileState(W, a.fileUri)?.waitingFor).toBe('live');

    enable();
    await settleAll();
    expect(real.analysed()).toEqual([a.content, a.content]);
  });

  it('keeps the content when Disable lands while admission waits, and runs it on Enable', async () => {
    const timers = createFakeTimers();
    const store = new MemoryQuotaStore();
    const ledger = new QuotaLedger({
      store,
      windowId: 'w',
      clock: timers,
      reservePerAnalysis: RESERVE_PER_ANALYSIS,
    });
    const controller = new LiveController({
      clock: timers,
      enabled: () => true,
      trusted: () => true,
      credentialPresent: () => true,
      ledger,
    });
    const real = new ScriptedDetector('claude');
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
    const scheduler = new Scheduler({
      inner: { submit: () => {}, closed: () => {} },
      detector,
      cache: new ResultCache({ store: createMemoryCacheStore(), now: () => 0 }),
      hash: sha256Hex,
      log: () => {},
      clock: timers,
      quietMs: 0,
      cooldownMs: 0,
      maxConcurrent: 2,
      admission: modeAdmission({ detector, controller }),
    });
    const release = store.hold();
    const a = snap('A', 'a');
    scheduler.submit(a);

    controller.disable();
    detector.cancelLive();
    release();
    await settleAll();

    expect(real.calls).toHaveLength(0);
    expect(scheduler.fileState(W, a.fileUri)?.waitingFor).toBe('live');
    ledger.invalidate();
    expect(ledger.view()).toMatchObject({
      attemptsUsed: 0,
      attemptsReserved: 0,
    });

    controller.enable();
    await settleAll();
    expect(real.analysed()).toEqual([a.content]);
  });

  it('cancels only analyses that started in real mode', async () => {
    const { scheduler, mock, detector } = liveSetup({ mode: 'mock' });
    scheduler.submit(snap('A', 'a'));
    expect(mock.calls).toHaveLength(1);
    detector.cancelLive();
    expect(mock.calls[0].signal.aborted).toBe(false);
  });

  it('never holds mock-mode work, and drains held work on a switch to mock', async () => {
    const mockMode = liveSetup({ mode: 'mock' });
    mockMode.scheduler.submit(snap('A', 'a'));
    expect(mockMode.mock.calls).toHaveLength(1);

    const realMode = liveSetup();
    realMode.scheduler.submit(snap('B', 'b'));
    expect(realMode.mock.calls).toHaveLength(0);
    realMode.detector.setMode('mock');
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

function usageSetup(
  options: {
    attemptLimit?: number;
    requests?: number;
    failures?: unknown[];
    maxConcurrent?: number;
  } = {},
) {
  const timers = createFakeTimers();
  const ledger = new QuotaLedger({
    store: new MemoryQuotaStore(),
    windowId: 'w',
    clock: timers,
    reservePerAnalysis: RESERVE_PER_ANALYSIS,
    ...(options.attemptLimit !== undefined && {
      attemptLimit: options.attemptLimit,
    }),
  });
  const controller = new LiveController({
    clock: timers,
    enabled: () => true,
    trusted: () => true,
    credentialPresent: () => true,
    ledger,
  });
  const failures = options.failures ?? [];
  let sent = 0;
  const client = controller.wrap(() => {
    sent++;
    const failure = failures.shift();
    return failure === undefined
      ? Promise.resolve({})
      : Promise.reject(failure);
  });
  const real = new RequestingDetector(client, options.requests ?? 8);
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
    maxConcurrent: options.maxConcurrent ?? 2,
    admission: modeAdmission({ detector, controller }),
  });
  const usage = () => {
    ledger.invalidate();
    return ledger.view();
  };
  return {
    timers,
    ledger,
    controller,
    real,
    scheduler,
    cache,
    lines,
    usage,
    sent: () => sent,
  };
}

describe('paid attempts stay bounded (card 15)', () => {
  it('runs at most 2 at once and never more attempts than the limit with 20 files', async () => {
    const { scheduler, real, usage, sent } = usageSetup({ attemptLimit: 5 });
    twenty().forEach((s) => scheduler.submit(s));
    await settleAll();

    expect(real.maxRunning).toBeLessThanOrEqual(2);
    expect(real.analysed).toHaveLength(5);
    expect(usage()).toMatchObject({ attemptsUsed: 5, requestsUsed: 40 });
    expect(sent()).toBe(40);
    expect(scheduler.pendingCount()).toBe(15);
  });

  it('charges no attempt for an analysis that sends no request', async () => {
    const { scheduler, real, usage } = usageSetup({
      attemptLimit: 1,
      requests: 0,
    });
    scheduler.submit(snap('A', 'a'));
    scheduler.submit(snap('B', 'b'));
    await settleAll();
    expect(real.analysed).toHaveLength(2);
    expect(usage().attemptsUsed).toBe(0);
  });

  it('serves cache hits while the limit holds', async () => {
    const { scheduler, cache, lines } = usageSetup({ attemptLimit: 0 });
    const a = snap('A', 'a');
    const identity = {
      ...identityOf(a),
      detectorId: 'technicalcredit',
      detectorVersion: 'claude:1',
    };
    await cache.store(identity, {
      ok: true,
      output: {
        detectorId: 'technicalcredit',
        detectorVersion: 'claude:1',
        findings: [],
      },
    });
    scheduler.submit(a);
    expect(lines.some((l) => l.includes(' cache hit '))).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it("resumes after attempts age out, with only each file's latest content", async () => {
    const { scheduler, real, timers } = usageSetup({ attemptLimit: 1 });
    scheduler.submit(snap('Z', 'z'));
    await settleAll();
    scheduler.submit(snap('A', 'old', 1));
    const latest = snap('A', 'new', 2);
    scheduler.submit(latest);
    await settleAll();
    expect(real.analysed).toHaveLength(1);

    timers.advance(USAGE_WINDOW_MS);
    await settleAll();

    expect(real.analysed[1]).toBe(latest.content);
    expect(real.analysed).toHaveLength(2);
  });

  it('adds nothing for repeated or unchanged events', async () => {
    const { scheduler, sent } = usageSetup();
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

describe('failures fail safely through the scheduler (card 15)', () => {
  it('pauses on a rate limit, then resumes the rest and retries the stopped file once', async () => {
    const { scheduler, real, timers, usage, lines } = usageSetup({
      requests: 1,
      maxConcurrent: 1,
      failures: [new LiveCallError('rate-limit', '429', 5_000)],
    });
    const [a, b] = [snap('A', 'a'), snap('B', 'b')];
    scheduler.submit(a);
    scheduler.submit(b);
    await settleAll();

    expect(real.analysed).toEqual([a.content]);
    expect(lines.some((l) => l.includes('cache stored'))).toBe(false);
    expect(scheduler.fileState(W, b.fileUri)?.waitingFor).toBe('live');
    expect(usage()).toMatchObject({ attemptsUsed: 1, requestsUsed: 1 });

    timers.advance(5_000);
    await settleAll();

    expect(real.analysed.sort()).toEqual(
      [a.content, a.content, b.content].sort(),
    );
    // The retry sent a request too, so it counts as another paid attempt.
    expect(usage().attemptsUsed).toBe(3);
  });

  it('does not loop when the retry is rate limited again', async () => {
    const { scheduler, real, timers } = usageSetup({
      requests: 1,
      failures: [
        new LiveCallError('rate-limit', '429', 1_000),
        new LiveCallError('rate-limit', '429', 1_000),
      ],
    });
    const a = snap('A', 'a');
    scheduler.submit(a);
    await settleAll();
    timers.advance(1_000);
    await settleAll();
    timers.advance(1_000);
    await settleAll();

    expect(real.analysed).toEqual([a.content, a.content]);
    expect(scheduler.fileState(W, a.fileUri)?.interrupted).toBeDefined();
  });

  it('counts every request sent, the failed one included, and never retries an ordinary failure', async () => {
    const { scheduler, real, usage } = usageSetup({
      requests: 1,
      failures: [new LiveCallError('other', '500')],
    });
    scheduler.submit(snap('A', 'a'));
    await settleAll();
    expect(usage()).toMatchObject({ attemptsUsed: 1, requestsUsed: 1 });
    expect(real.analysed).toHaveLength(1);
  });
});
