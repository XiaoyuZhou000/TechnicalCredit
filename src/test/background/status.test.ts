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
import type { VersionChange } from '@/background/detector/versionTracker';
import type { FileSnapshot } from '@/background/events/fileEvents';
import type { LiveStatus } from '@/background/live/liveController';
import { Scheduler, type Admission } from '@/background/scheduler/scheduler';
import { BackgroundStatus } from '@/background/status/backgroundStatus';
import { StatusFeed } from '@/background/status/statusFeed';
import { renderStatusHtml } from '@/background/status/statusView';
import { createFakeTimers } from '@/test/background/fakeTimers';
import {
  A_URI as DEP_A,
  B_URI as DEP_URI,
  HASH as DEP,
  harness as fingerprintHarness,
  ok as depOk,
  selectionFor,
  snapshot as depSnapshot,
} from '@/test/background/fingerprintScheduler';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';

/** Offline tests for card 09's read-only status surfaces: no `vscode`, no live client. */

const W = 'file:///w';
const A_URI = 'file:///w/A.java';
const B_URI = 'file:///w/B.java';

interface Call {
  readonly input: DetectorInput;
  resolve(result: DetectorResult): void;
}

/** Resolves only when the test says so, or once aborted. */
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

function ok(findings: number): DetectorResult {
  return {
    ok: true,
    output: {
      detectorId: 'scripted',
      detectorVersion: '1',
      findings: Array.from({ length: findings }, (_, line) => ({
        line,
        result: {
          is_tc_candidate: true,
          category: 'modularity',
          benefit: 'b',
          conditions: 'c',
          signals: ['finding-signal'],
          not_tc_reason: null,
        },
      })),
    },
  };
}

const failed: DetectorResult = {
  ok: false,
  failure: { kind: 'failed', message: 'nope' },
};

function snapshot(
  fileUri: string,
  content: string,
  version = 1,
  observedAt = 0,
): FileSnapshot {
  return {
    workspaceId: W,
    fileUri,
    languageId: 'java',
    version,
    content,
    trigger: 'edit',
    observedAt,
  };
}

function identity(s: FileSnapshot): CacheIdentity {
  return {
    workspaceId: s.workspaceId,
    fileUri: s.fileUri,
    contentHash: sha256Hex(s.content),
    detectorId: 'scripted',
    detectorVersion: '1',
  };
}

/** Lets every pending promise chain and microtask run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Card 11: a version tracker that never reports a change, for status tests about other things. */
const STILL_TRACKER = {
  lastChange: (): VersionChange | undefined => undefined,
  onChange: (): (() => void) => () => undefined,
};

function harness(options: { quietMs?: number; cooldownMs?: number } = {}) {
  const clock = createFakeTimers();
  const detector = new ScriptedDetector();
  const store = createMemoryCacheStore();
  const cache = new ResultCache({ store, now: () => clock.now() });
  const lines: string[] = [];
  const scheduler = new Scheduler({
    inner: { submit: () => undefined, closed: () => undefined },
    detector,
    cache,
    hash: sha256Hex,
    log: (line) => lines.push(line),
    clock,
    quietMs: options.quietMs ?? 0,
    cooldownMs: options.cooldownMs ?? 0,
  });
  return { clock, detector, store, cache, lines, scheduler };
}

describe('scheduler file listing (card 09)', () => {
  it('lists nothing before any report', () => {
    expect(harness().scheduler.files()).toEqual([]);
  });

  it('lists every tracked file, sorted, with its location and state', () => {
    const { scheduler } = harness();
    const b = snapshot(B_URI, 'class B {}');
    const a = snapshot(A_URI, 'class A {}');
    scheduler.submit(b);
    scheduler.submit(a);

    const files = scheduler.files();

    expect(files.map((f) => f.fileUri)).toEqual([A_URI, B_URI]);
    expect(files[0]).toMatchObject({
      workspaceId: W,
      fileUri: A_URI,
      latestHash: sha256Hex(a.content),
      open: true,
      active: { n: 2, version: 1, contentHash: sha256Hex(a.content) },
    });
    expect(Object.isFrozen(files)).toBe(true);
    expect(Object.isFrozen(files[0])).toBe(true);
  });

  it('reports the latest result as current, then stale once the file changes', async () => {
    const { scheduler, detector } = harness();
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    detector.calls[0].resolve(ok(2));
    await settle();

    expect(scheduler.files()[0].latest).toMatchObject({
      source: 'detector',
      ok: true,
      findings: 2,
      version: 1,
      current: true,
    });

    scheduler.submit(snapshot(A_URI, 'class A { int x; }', 2));

    expect(scheduler.files()[0].latest).toMatchObject({
      source: 'detector',
      version: 1,
      current: false,
    });
  });

  it('reports a failure as a failed latest outcome', async () => {
    const { scheduler, detector } = harness();
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    detector.calls[0].resolve(failed);
    await settle();

    const latest = scheduler.files()[0].latest;
    expect(latest).toMatchObject({ source: 'detector', ok: false });
    expect(latest?.findings).toBeUndefined();
  });

  it('reports a cache answer as the latest outcome', async () => {
    const { scheduler, cache } = harness();
    const a = snapshot(A_URI, 'class A {}');
    await cache.store(identity(a), ok(3));

    scheduler.submit(a);

    expect(scheduler.files()[0].latest).toMatchObject({
      source: 'cache',
      ok: true,
      findings: 3,
      current: true,
    });
  });

  it('never lists a closed file once its kept cooldown record expired', async () => {
    const { scheduler, detector, clock } = harness({ cooldownMs: 30_000 });
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    detector.calls[0].resolve(ok(1));
    await settle();
    scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 0 });

    expect(scheduler.files()).toMatchObject([{ fileUri: A_URI, open: false }]);
    clock.advance(30_000);
    expect(scheduler.files()).toEqual([]);
  });
});

describe('scheduler change notifications (card 09)', () => {
  it('sends one notification for a burst of changes, after the burst', async () => {
    const { scheduler } = harness();
    let calls = 0;
    scheduler.onChange(() => calls++);

    for (let i = 0; i < 20; i++) {
      scheduler.submit(snapshot(A_URI, `class A { ${i} }`, i + 1));
    }

    expect(calls).toBe(0);
    await settle();
    expect(calls).toBe(1);
  });

  it('logs a throwing listener once and still calls the others', async () => {
    const { scheduler, lines } = harness();
    let second = 0;
    scheduler.onChange(() => {
      throw new Error('boom');
    });
    scheduler.onChange(() => second++);

    scheduler.submit(snapshot(A_URI, 'class A {}'));
    await settle();

    expect(second).toBe(1);
    expect(
      lines.filter((l) => l.includes('status listener error: boom')),
    ).toHaveLength(1);
  });

  it('stops notifying after unsubscribe and after dispose', async () => {
    const { scheduler } = harness();
    let first = 0;
    let second = 0;
    const unsubscribe = scheduler.onChange(() => first++);
    scheduler.onChange(() => second++);

    unsubscribe();
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    await settle();
    scheduler.dispose();
    await settle();

    expect(first).toBe(0);
    expect(second).toBe(1);
  });

  it('notifies nothing that was not a decision, such as reading state', async () => {
    const { scheduler } = harness();
    let calls = 0;
    scheduler.onChange(() => calls++);

    scheduler.files();
    scheduler.fileState(W, A_URI);
    scheduler.stats();
    await settle();

    expect(calls).toBe(0);
  });
});

describe('background status model (card 09 US3)', () => {
  const LABEL = 'Sprint 1 mock detector';

  function withStatus(options: { quietMs?: number; cooldownMs?: number } = {}) {
    const run = harness(options);
    const status = new BackgroundStatus({
      scheduler: run.scheduler,
      cache: run.cache,
      clock: run.clock,
      detector: run.detector,
      label: () => LABEL,
      tracker: STILL_TRACKER,
      limit: 2,
    });
    return { ...run, status };
  }

  it('labels the session and counts its work from the scheduler and the cache', async () => {
    const { scheduler, detector, cache, status } = withStatus();
    const b = snapshot(B_URI, 'class B {}');
    await cache.store(identity(b), ok(1));
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    scheduler.submit(b);
    detector.calls[0].resolve(ok(2));
    await settle();

    const snap = status.snapshot();

    expect(snap).toMatchObject({
      label: LABEL,
      detector: 'scripted@1',
      session: {
        analyses: 1,
        skipped: 0,
        followUps: 0,
        repeats: 0,
        cacheHits: 1,
        cacheMisses: 1,
        cacheStored: 2,
      },
    });
    expect(snap.files).toEqual(scheduler.files());
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.session)).toBe(true);
  });

  it('reads the label on every snapshot, so it follows a detector switch (card 14)', () => {
    const run = harness();
    let label = 'Sprint 1 mock detector';
    const status = new BackgroundStatus({
      scheduler: run.scheduler,
      cache: run.cache,
      clock: run.clock,
      detector: run.detector,
      label: () => label,
      tracker: STILL_TRACKER,
      limit: 2,
    });
    expect(status.snapshot().label).toBe('Sprint 1 mock detector');

    label = 'Claude detector (live calls disabled: waits for card 15)';
    expect(status.snapshot().label).toBe(
      'Claude detector (live calls disabled: waits for card 15)',
    );
  });

  it('points nextChangeAt at the earliest future deadline, including a kept record expiry', async () => {
    const { scheduler, detector, clock, status } = withStatus({
      quietMs: 3000,
      cooldownMs: 30_000,
    });
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    expect(status.snapshot().nextChangeAt).toBe(3000);

    clock.advance(3000);
    detector.calls[0].resolve(ok(1));
    await settle(); // settles at 3 s, cooling until 33 s
    scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 3000 });

    expect(status.snapshot().files[0]).toMatchObject({
      open: false,
      keptUntil: 33_000,
    });
    expect(status.snapshot().nextChangeAt).toBe(33_000);
    clock.advance(30_000);
    expect(status.snapshot().nextChangeAt).toBeUndefined();
    expect(status.snapshot().files).toEqual([]);
  });

  it('delivers scheduler changes to subscribers', async () => {
    const { scheduler, status } = withStatus();
    let calls = 0;
    const unsubscribe = status.subscribe(() => calls++);

    scheduler.submit(snapshot(A_URI, 'class A {}'));
    await settle();
    unsubscribe();
    scheduler.submit(snapshot(B_URI, 'class B {}'));
    await settle();

    expect(calls).toBe(1);
  });
});

describe('status page rendering (card 09 US3)', () => {
  const time = (ms: number): string => `t+${ms}`;

  function render(status: BackgroundStatus): string {
    return renderStatusHtml(status.snapshot(), {
      nonce: 'NONCE123',
      formatTime: time,
    });
  }

  function withStatus(options: { quietMs?: number; cooldownMs?: number } = {}) {
    const run = harness(options);
    const status = new BackgroundStatus({
      scheduler: run.scheduler,
      cache: run.cache,
      clock: run.clock,
      detector: run.detector,
      label: () => 'Sprint 1 mock detector',
      tracker: STILL_TRACKER,
      limit: 2,
    });
    return { ...run, status };
  }

  it('shows an empty state before any file is reported', () => {
    const html = render(withStatus().status);

    expect(html).toContain('No Java files tracked yet');
    expect(html).toContain('Sprint 1 mock detector');
  });

  it('shows the label, the counters and each row', async () => {
    const { scheduler, detector, clock, status } = withStatus({
      quietMs: 3000,
      cooldownMs: 30_000,
    });
    const a = snapshot(A_URI, 'class A {}');
    scheduler.submit(a);
    clock.advance(3000); // A starts
    const c = snapshot(A_URI, 'class A { int x; }', 2, 3000);
    scheduler.submit(c); // waits behind A, then the cooldown

    const html = render(status);

    expect(html).toContain('Sprint 1 mock detector');
    expect(html).toContain('A.java');
    expect(html).toContain(A_URI);
    expect(html).toContain(`v1 ${sha256Hex(a.content).slice(0, 8)}`);
    expect(html).toContain(`v2 ${sha256Hex(c.content).slice(0, 8)}`);
    expect(html).toContain('quiet');
    expect(html).toContain('t+6000');

    detector.calls[0].resolve(ok(2));
    await settle();
    const after = render(status);

    expect(after).toContain('cooldown');
    expect(after).toContain('t+33000');
    expect(after).toContain('stale');
    expect(after).toContain('2 findings');
    expect(after).toMatch(/Analyses<\/dt>\s*<dd>1</);
  });

  it('marks a current result, a failure and a cache answer', async () => {
    const { scheduler, detector, cache, status } = withStatus();
    const b = snapshot(B_URI, 'class B {}');
    await cache.store(identity(b), ok(1));
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    scheduler.submit(b);
    scheduler.submit(snapshot('file:///w/C.java', 'class C {}'));
    detector.calls[0].resolve(ok(2));
    detector.calls[1].resolve(failed);
    await settle();

    const html = render(status);

    expect(html).toMatch(/A\.java[\s\S]*current[\s\S]*2 findings/);
    expect(html).toMatch(/B\.java[\s\S]*cached[\s\S]*1 finding/);
    expect(html).toMatch(/C\.java[\s\S]*failed/);
  });

  it('declares a strict CSP and has no scripts, forms, inputs or handlers', async () => {
    const { scheduler, status } = withStatus();
    scheduler.submit(snapshot(A_URI, 'class A {}'));

    const html = render(status);

    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-NONCE123'">`,
    );
    expect(html).toContain('<style nonce="NONCE123">');
    expect(html).not.toMatch(/<script|<form|<input|<button|\son[a-z]+=/i);
  });
});

describe('status feed: live and truthful (card 09 US4)', () => {
  function feedHarness(
    options: { quietMs?: number; cooldownMs?: number } = {},
  ) {
    const run = harness(options);
    const status = new BackgroundStatus({
      scheduler: run.scheduler,
      cache: run.cache,
      clock: run.clock,
      detector: run.detector,
      label: () => 'Sprint 1 mock detector',
      tracker: STILL_TRACKER,
      limit: 2,
    });
    const renders: string[] = [];
    const feed = new StatusFeed({
      status,
      clock: run.clock,
      render: (html) => renders.push(html),
      nonce: () => 'N',
      formatTime: (ms) => `t+${ms}`,
    });
    return { ...run, status, renders, feed };
  }

  it('renders a burst of changes at most once per 200 ms, ending on the final state (FR-008, SC-004)', async () => {
    const { scheduler, clock, renders } = feedHarness({ quietMs: 3000 });
    expect(renders).toHaveLength(1); // the first render, on opening

    let last = snapshot(A_URI, 'class A { 0 }');
    for (let i = 1; i <= 20; i++) {
      clock.advance(2); // 20 changes in 40 ms
      last = snapshot(A_URI, `class A { ${i} }`, i + 1, clock.now());
      scheduler.submit(last);
      await settle();
    }

    expect(renders).toHaveLength(1);
    clock.advance(200);
    expect(renders).toHaveLength(2);
    expect(renders[1]).toContain(`v21 ${sha256Hex(last.content).slice(0, 8)}`);
  });

  it('refreshes at a kept record expiry, with no event and no polling before it (FR-011, US4-3)', async () => {
    const { scheduler, detector, clock, renders } = feedHarness({
      cooldownMs: 30_000,
    });
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    detector.calls[0].resolve(ok(1));
    await settle();
    scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 0 });
    await settle();
    clock.advance(200);
    const before = renders.length;

    expect(renders.at(-1)).toContain('closed · cooldown until t+30000');
    clock.advance(30_000 - 200 - 1);
    expect(renders).toHaveLength(before);
    clock.advance(1);

    expect(renders).toHaveLength(before + 1);
    expect(renders.at(-1)).toContain('No Java files tracked yet');
  });

  it('shows a result that settled after the file changed as stale, never current (US4-2)', async () => {
    const { scheduler, detector, clock, renders } = feedHarness();
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    scheduler.submit(snapshot(A_URI, 'class A { int x; }', 2));
    detector.calls[0].resolve(ok(1));
    await settle();
    clock.advance(200);

    expect(renders.at(-1)).toContain('stale · analysed v1');
    expect(renders.at(-1)).not.toContain('current ·');
  });

  it('escapes a file location full of markup (US4-4, SC-005)', async () => {
    const { scheduler, clock, renders } = feedHarness();
    const nasty = `file:///w/<script>alert(1)</script>&"'.java`;
    scheduler.submit(snapshot(nasty, 'class A {}'));
    await settle();
    clock.advance(200);

    const html = renders.at(-1) ?? '';
    expect(html).toContain(
      '&lt;script&gt;alert(1)&lt;/script&gt;&amp;&quot;&#39;.java',
    );
    expect(html).not.toMatch(/<script/i);
  });
});

describe('status feed: observes only, leaves nothing behind (card 09 US5)', () => {
  function statusOf(run: ReturnType<typeof harness>): BackgroundStatus {
    return new BackgroundStatus({
      scheduler: run.scheduler,
      cache: run.cache,
      clock: run.clock,
      detector: run.detector,
      label: () => 'Sprint 1 mock detector',
      tracker: STILL_TRACKER,
      limit: 2,
    });
  }

  /** One scripted session; returns what it did. */
  async function session(withFeed: boolean) {
    const run = harness({ quietMs: 3000, cooldownMs: 30_000 });
    const feed = withFeed
      ? new StatusFeed({
          status: statusOf(run),
          clock: run.clock,
          render: () => undefined,
          nonce: () => 'N',
        })
      : undefined;
    const step = async (ms: number): Promise<void> => {
      for (let left = ms; left > 0; left -= 100) {
        run.clock.advance(Math.min(100, left));
        await settle();
      }
    };
    run.scheduler.submit(snapshot(A_URI, 'class A { 1 }', 1, run.clock.now()));
    await step(3000);
    run.detector.calls[0].resolve(ok(1));
    await settle();
    run.scheduler.submit(snapshot(A_URI, 'class A { 2 }', 2, run.clock.now()));
    run.scheduler.submit(snapshot(B_URI, 'class B {}', 1, run.clock.now()));
    await step(31_000);
    for (const call of run.detector.calls.slice(1)) {
      call.resolve(ok(2));
    }
    await settle();
    feed?.dispose();
    return {
      calls: run.detector.calls.map((c) => [c.input.fileUri, c.input.version]),
      cache: run.cache.stats(),
      stats: run.scheduler.stats(),
    };
  }

  it('changes nothing about the session it watches (US5-1, SC-006)', async () => {
    expect(await session(true)).toEqual(await session(false));
  });

  it('clears its timers and stops rendering once disposed (US5-2)', async () => {
    const run = harness({ cooldownMs: 30_000 });
    let renders = 0;
    const feed = new StatusFeed({
      status: statusOf(run),
      clock: run.clock,
      render: () => renders++,
      nonce: () => 'N',
    });
    run.scheduler.submit(snapshot(A_URI, 'class A {}'));
    run.detector.calls[0].resolve(ok(1));
    await settle();
    run.scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 0 });
    await settle();
    run.clock.advance(200); // a render; it sets the refresh for the kept record's expiry
    run.scheduler.submit(snapshot(B_URI, 'class B {}'));
    await settle(); // a throttled render is now pending too
    expect(run.clock.pendingCount).toBe(2);
    const before = renders;

    feed.dispose();

    expect(run.clock.pendingCount).toBe(0);
    run.scheduler.submit(snapshot(B_URI, 'class B { int x; }', 2));
    await settle();
    run.clock.advance(60_000);
    expect(renders).toBe(before);
  });

  it('gets no notification after the scheduler is disposed (US5-3)', async () => {
    const run = harness();
    let renders = 0;
    const feed = new StatusFeed({
      status: statusOf(run),
      clock: run.clock,
      render: () => renders++,
      nonce: () => 'N',
    });

    run.scheduler.dispose();
    run.scheduler.submit(snapshot(A_URI, 'class A {}'));
    await settle();
    run.clock.advance(1000);

    expect(renders).toBe(1); // only the opening render
    expect(run.clock.pendingCount).toBe(0);
    feed.dispose();
  });

  it('survives a render that throws, and scheduling never notices (US5-4)', async () => {
    const run = harness();
    let attempts = 0;
    const errors: unknown[] = [];
    const feed = new StatusFeed({
      status: statusOf(run),
      clock: run.clock,
      render: () => {
        attempts++;
        throw new Error('webview gone');
      },
      nonce: () => 'N',
      onError: (error) => errors.push(error),
    });

    run.scheduler.submit(snapshot(A_URI, 'class A {}'));
    await settle();
    run.clock.advance(200);
    run.scheduler.submit(snapshot(B_URI, 'class B {}'));
    await settle();
    run.clock.advance(200);

    expect(run.detector.calls).toHaveLength(2);
    expect(attempts).toBe(3);
    expect(errors).toHaveLength(3);
    feed.dispose();
  });
});

describe('review fixes (PR #12)', () => {
  it('notifies when a file closes with nothing waiting', async () => {
    const { scheduler, detector } = harness();
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    detector.calls[0].resolve(ok(1));
    await settle();
    let calls = 0;
    scheduler.onChange(() => calls++);

    scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 0 });
    await settle();

    expect(calls).toBe(1);
    expect(scheduler.files()).toEqual([]);
  });

  it('notifies when a close keeps a cooldown record, so the page can show it', async () => {
    const { scheduler, detector } = harness({ cooldownMs: 30_000 });
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    detector.calls[0].resolve(ok(1));
    await settle();
    let calls = 0;
    scheduler.onChange(() => calls++);

    scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 0 });
    await settle();

    expect(calls).toBe(1);
    expect(scheduler.files()[0]).toMatchObject({
      open: false,
      keptUntil: 30_000,
    });
  });

  it('notifies when an expired kept record is swept or dropped on read', async () => {
    const { scheduler, detector, clock } = harness({ cooldownMs: 30_000 });
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    detector.calls[0].resolve(ok(1));
    await settle();
    scheduler.closed({ workspaceId: W, fileUri: A_URI, observedAt: 0 });
    await settle();
    let calls = 0;
    scheduler.onChange(() => calls++);
    clock.advance(30_000);

    expect(scheduler.files()).toEqual([]); // the read drops the expired record
    await settle();
    expect(calls).toBe(1);
    scheduler.files(); // nothing left to drop
    await settle();
    expect(calls).toBe(1);
  });

  it('says waiting work is behind the running request once its deadline has passed', async () => {
    const { scheduler, clock, cache, detector } = harness({ quietMs: 3000 });
    const status = new BackgroundStatus({
      scheduler,
      cache,
      clock,
      detector,
      label: () => 'Sprint 1 mock detector',
      tracker: STILL_TRACKER,
      limit: 2,
    });
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    clock.advance(3000); // A starts
    scheduler.submit(snapshot(A_URI, 'class A { int x; }', 2, 3000));
    const render = (): string =>
      renderStatusHtml(status.snapshot(), {
        nonce: 'N',
        formatTime: (ms) => `t+${ms}`,
      });

    expect(render()).toContain('quiet until t+6000');
    clock.advance(6000); // 9 s: the quiet deadline has passed while A still runs

    const html = render();
    expect(html).toContain('after running request');
    expect(html).not.toContain('until t+6000');
  });
});

describe('detector version change and call limit on the status page (card 11 US5)', () => {
  const CHANGE: VersionChange = {
    from: { detectorId: 'mock', detectorVersion: 'mock-1' },
    to: { detectorId: 'mock', detectorVersion: 'mock-2' },
    source: 'startup',
    at: 5000,
    scheduled: 3,
  };

  /** A tracker stub whose last change the test sets, and whose listeners it can fire. */
  function stubTracker() {
    let change: VersionChange | undefined;
    const listeners = new Set<() => void>();
    return {
      lastChange: () => change,
      onChange: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      set: (next: VersionChange | undefined) => {
        change = next;
      },
      fire: () => listeners.forEach((listener) => listener()),
      listenerCount: () => listeners.size,
    };
  }

  function withTracker(limit = 2) {
    const clock = createFakeTimers();
    const detector = new ScriptedDetector();
    const cache = new ResultCache({
      store: createMemoryCacheStore(),
      now: () => clock.now(),
    });
    const scheduler = new Scheduler({
      inner: { submit: () => undefined, closed: () => undefined },
      detector,
      cache,
      hash: sha256Hex,
      log: () => undefined,
      clock,
      quietMs: 0,
      cooldownMs: 0,
      maxConcurrent: limit,
    });
    const tracker = stubTracker();
    const status = new BackgroundStatus({
      scheduler,
      cache,
      clock,
      detector,
      label: () => 'Sprint 1 mock detector',
      tracker,
      limit,
    });
    const page = (): string =>
      renderStatusHtml(status.snapshot(), {
        nonce: 'n0nce',
        formatTime: (ms) => `t+${ms}`,
      });
    return { scheduler, detector, tracker, status, page };
  }

  it('has no version change until the tracker reports one, then shows it frozen', () => {
    const { status, tracker } = withTracker();
    expect(status.snapshot().versionChange).toBeUndefined();

    tracker.set(CHANGE);
    const shown = status.snapshot().versionChange;

    expect(shown).toEqual(CHANGE);
    expect(Object.isFrozen(shown)).toBe(true);
  });

  it('reports the running count and the limit', () => {
    const { scheduler, status } = withTracker(2);
    expect(status.snapshot().concurrency).toEqual({ running: 0, limit: 2 });

    scheduler.submit(snapshot(A_URI, 'class A {}'));
    scheduler.submit(snapshot(B_URI, 'class B {}'));
    scheduler.submit(snapshot('file:///w/C.java', 'class C {}'));

    expect(status.snapshot().concurrency).toEqual({ running: 2, limit: 2 });
  });

  it('notifies subscribers on a tracker change, and unsubscribes from both sources', () => {
    const { status, tracker } = withTracker();
    let calls = 0;
    const unsubscribe = status.subscribe(() => calls++);

    tracker.fire();
    expect(calls).toBe(1);

    unsubscribe();
    expect(tracker.listenerCount()).toBe(0);
  });

  it('renders the change row, the running line and the slot wait', () => {
    const { scheduler, tracker, page } = withTracker(2);
    tracker.set(CHANGE);
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    scheduler.submit(snapshot(B_URI, 'class B {}'));
    scheduler.submit(snapshot('file:///w/C.java', 'class C {}'));

    const html = page();

    expect(html).toContain(
      'Detector version changed: mock@mock-1 → mock@mock-2 (startup), 3 files scheduled, t+5000',
    );
    expect(html).toContain('Running: 2 / 2');
    expect(html).toContain('waiting for a free slot');
  });

  it('shows no change row without a change, and "no limit" for 0', () => {
    const { page } = withTracker(0);
    const html = page();

    expect(html).not.toContain('Detector version changed');
    expect(html).toContain('Running: 0 / no limit');
  });

  it('escapes a version string from the setting', () => {
    const { tracker, page } = withTracker();
    tracker.set({
      ...CHANGE,
      to: { detectorId: 'mock', detectorVersion: '<script>x</script>' },
      scheduled: 1,
    });
    const html = page();

    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('1 file scheduled');
  });
});

describe('live analysis on the status page (card 15)', () => {
  const time = (ms: number): string => `t+${ms}`;

  function liveStatus(
    live: LiveStatus | undefined,
    admission?: Admission,
  ): { status: BackgroundStatus; scheduler: Scheduler } {
    const clock = createFakeTimers();
    const detector = new ScriptedDetector();
    const cache = new ResultCache({
      store: createMemoryCacheStore(),
      now: () => clock.now(),
    });
    const scheduler = new Scheduler({
      inner: { submit: () => undefined, closed: () => undefined },
      detector,
      cache,
      hash: sha256Hex,
      log: () => undefined,
      clock,
      quietMs: 0,
      cooldownMs: 0,
      ...(admission !== undefined && { admission }),
    });
    const status = new BackgroundStatus({
      scheduler,
      cache,
      clock,
      detector,
      label: () => 'Claude detector',
      tracker: STILL_TRACKER,
      limit: 2,
      live: { status: () => live, onChange: () => () => undefined },
    });
    return { status, scheduler };
  }

  const render = (status: BackgroundStatus): string =>
    renderStatusHtml(status.snapshot(), { nonce: 'N', formatTime: time });

  const base: LiveStatus = {
    enabled: false,
    gate: { open: false, reason: 'off' },
    credential: 'present',
    attempts: { used: 0, reserved: 0, limit: 400 },
    requests: { used: 0, reserved: 0, limit: 3_200 },
  };

  it('shows no live section while the mock is in use', () => {
    const { status } = liveStatus(undefined);
    expect(status.snapshot().live).toBeUndefined();
    expect(render(status)).not.toContain('Live analysis');
  });

  it('says live analysis is off, with the key state and usage', () => {
    const html = render(liveStatus(base).status);
    expect(html).toContain('Live analysis: off');
    expect(html).toContain(
      'API key: present · Analyses in the last 24 h: 0 / 400 · Requests: 0 / 3,200',
    );
  });

  it('names the reason and the time a pause or limit ends', () => {
    expect(
      render(
        liveStatus({
          ...base,
          enabled: true,
          gate: { open: false, reason: 'paused', pausedUntil: 30_000 },
        }).status,
      ),
    ).toContain('Live analysis: waiting · rate limited until t+30000');
    expect(
      render(
        liveStatus({
          ...base,
          enabled: true,
          attempts: { used: 399, reserved: 1, limit: 400 },
          gate: { open: false, reason: 'limit', resetsAt: 90_000 },
        }).status,
      ),
    ).toContain('usage limit reached until t+90000');
  });

  it('shows reserved usage next to what is used', () => {
    const html = render(
      liveStatus({
        ...base,
        enabled: true,
        gate: { open: true },
        attempts: { used: 3, reserved: 2, limit: 400 },
        requests: { used: 24, reserved: 96, limit: 3_200 },
      }).status,
    );
    expect(html).toContain(
      'Analyses in the last 24 h: 3 / 400 (2 reserved) · Requests: 24 / 3,200 (96 reserved)',
    );
  });

  it('tells the engineer what to do about a rejected key, including the mock detector', () => {
    const html = render(
      liveStatus({
        ...base,
        enabled: true,
        credential: 'invalid',
        gate: { open: false, reason: 'credential-invalid' },
      }).status,
    );
    expect(html).toContain('Live analysis: waiting · API key rejected');
    expect(html).toContain('The API key was rejected.');
    expect(html).toContain('Retry Live Background Analysis');
    expect(html).toContain(
      'technicalcredit.background.detector to &quot;mock&quot;',
    );
  });

  it('explains an unavailable usage record and that no paid call is made', () => {
    const html = render(
      liveStatus({
        ...base,
        enabled: true,
        gate: { open: false, reason: 'quota-unavailable' },
      }).status,
    );
    expect(html).toContain('Live analysis: waiting · usage record unavailable');
    expect(html).toContain('so no paid call is made');
  });

  it('says an exhausted allowance waits for the engineer, with no end time', () => {
    const html = render(
      liveStatus({
        ...base,
        enabled: true,
        gate: { open: false, reason: 'allowance-exhausted' },
      }).status,
    );
    expect(html).toContain('Live analysis: waiting · allowance exhausted</p>');
  });

  it('shows a file over the type cap as too large for live analysis', () => {
    const { status, scheduler } = liveStatus(base);
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    // The row as it reads once the real detector skipped the file for having too many types.
    const html = renderStatusHtml(
      {
        ...status.snapshot(),
        files: [
          {
            ...status.snapshot().files[0],
            latest: {
              source: 'detector',
              ok: false,
              skipped: 'too-many-types',
              version: 1,
              current: true,
              at: 0,
            },
          },
        ],
      },
      { nonce: 'N', formatTime: time },
    );
    expect(html).toContain('too large for live analysis (v1)');
  });

  it('shows interrupted content as waiting for an edit or Retry', () => {
    const { status, scheduler } = liveStatus(base);
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    const row = status.snapshot().files[0];
    const html = renderStatusHtml(
      {
        ...status.snapshot(),
        files: [
          {
            ...row,
            pending: undefined,
            waitingFor: undefined,
            interrupted: { version: 1, contentHash: 'a'.repeat(64) },
          },
        ],
      },
      { nonce: 'N', formatTime: time },
    );
    expect(html).toContain('interrupted · edit the file or run Retry');
  });

  it('refreshes at the end of a pause with no event', () => {
    const { status } = liveStatus({
      ...base,
      enabled: true,
      gate: { open: false, reason: 'paused', pausedUntil: 30_000 },
    });
    expect(status.snapshot().nextChangeAt).toBe(30_000);
  });

  it('shows a file with pending previews as waiting for labeling (card 17)', () => {
    const { status, scheduler } = liveStatus(undefined);
    scheduler.holdForLabeling(W, A_URI);
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    const html = render(status);
    expect(html).toContain('waiting for labeling to finish');
    expect(status.snapshot().session.analyses).toBe(0);

    scheduler.releaseFromLabeling(W, A_URI);
    expect(render(status)).not.toContain('waiting for labeling to finish');
  });

  it('shows a file held for the gate as waiting, never as analysed', () => {
    const { status, scheduler } = liveStatus(base, {
      refusal: () => 'live analysis off',
      onChange: () => () => undefined,
    });
    scheduler.submit(snapshot(A_URI, 'class A {}'));
    const html = render(status);
    expect(html).toContain('waiting for live analysis');
    expect(status.snapshot().session.analyses).toBe(0);
  });
});

describe('dependency-triggered work on the status page (card 23 US4)', () => {
  const TEXT = 'class A { B b; }';
  const B1 = selectionFor(TEXT, [[DEP_URI, DEP.B1]]);
  const B2 = selectionFor(TEXT, [[DEP_URI, DEP.B2]]);

  function setup(oneHop?: () => boolean) {
    let current = B1;
    const run = fingerprintHarness((uri) =>
      uri === DEP_A ? current : undefined,
    );
    const status = new BackgroundStatus({
      scheduler: run.scheduler,
      cache: new ResultCache({ store: createMemoryCacheStore(), now: () => 0 }),
      clock: run.clock,
      detector: run.detector,
      label: () => 'Sprint 1 mock detector',
      tracker: STILL_TRACKER,
      limit: 2,
      ...(oneHop !== undefined && { oneHop }),
    });
    const trigger = async () => {
      run.scheduler.submit(depSnapshot(TEXT));
      run.detector.calls.at(-1)?.resolve(depOk());
      await settle();
      current = B2;
      run.scheduler.dependenciesChanged({
        changed: DEP_URI,
        observedAt: 0,
        dependents: [DEP_A],
      });
    };
    const html = () =>
      renderStatusHtml(status.snapshot(), {
        nonce: 'N',
        formatTime: () => 'T',
      });
    return { run, status, trigger, html };
  }

  it('shows the six counts under one-hop scope, zeros included', () => {
    const { status, html } = setup(() => true);
    expect(status.snapshot().dependencyWork).toEqual({
      queued: 0,
      capped: 0,
      cacheHits: 0,
      calls: 0,
      held: 0,
      rechecked: 0,
    });
    expect(Object.isFrozen(status.snapshot().dependencyWork)).toBe(true);
    const page = html();
    expect(page).toContain('<h2>Dependency-triggered work</h2>');
    for (const name of [
      'Queued',
      'Capped (fan-out bound)',
      'Cache hits',
      'Detector calls',
      'Held (waiting to start)',
      'Rechecked (inputs changed, no call)',
    ]) {
      expect(page).toContain(`<dt>${name}</dt>`);
    }
  });

  it('shows them under current-file scope once any is above 0', async () => {
    const { trigger, status, html } = setup(() => false);
    expect(status.snapshot().dependencyWork).toBeUndefined();
    await trigger();
    expect(status.snapshot().dependencyWork).toMatchObject({ queued: 1 });
    expect(html()).toContain('<dt>Queued</dt>\n<dd>1</dd>');
  });

  it('leaves the page as it was otherwise', () => {
    const plain = setup();
    const page = plain.html();
    expect(plain.status.snapshot().dependencyWork).toBeUndefined();
    expect(page).not.toContain('Dependency-triggered work');
    const offScope = setup(() => false).html();
    expect(offScope).toBe(page);
  });

  it('renders numbers only', async () => {
    const { trigger, html } = setup(() => true);
    await trigger();
    const group =
      html()
        .split('<h2>Dependency-triggered work</h2>')[1]
        ?.split('</dl>')[0] ?? '';
    const values = [...group.matchAll(/<dd>([^<]*)<\/dd>/g)].map((m) => m[1]);
    expect(values).toHaveLength(6);
    for (const value of values) {
      expect(value).toMatch(/^\d+$/);
    }
  });
});
