import { ResultCache, sha256Hex } from '@/background/cache/resultCache';
import { RealDetector } from '@/background/detector/realDetector';
import type { Clock } from '@/background/scheduler/clock';
import { Scheduler } from '@/background/scheduler/scheduler';
import {
  RequestTimeline,
  type SchedulerObserver,
} from '@/background/scheduler/timeline';
import { enumerateConstructs } from '@/context/enumerateConstructs';
import {
  createBudgetClient,
  type UsageClient,
} from '@/measurement/budgetClient';
import {
  median,
  pausesOf,
  type PauseResult,
} from '@/measurement/cooldownStudy';
import {
  memoryStore,
  REQUESTS_PER_CONSTRUCT,
  type LiveEnvironment,
  type LiveFixture,
  type StopReason,
} from '@/measurement/liveSample';
import type { CurrentResult } from '@/measurement/replay';
import type { EditTrace, TraceEventKind } from '@/measurement/traces';

/**
 * Card 15A, review of PR #19: replays an edit trace in real time through the real scheduler and
 * the real detector, once per candidate cooldown, and measures the time from each pause in
 * editing until the current result exists. Billed: run only after the person paying approves
 * the run and its budget, which is a hard cap for the whole session.
 */

/** The most one live trace session may spend, over every cooldown it runs. */
export const MAX_TRACE_BUDGET = 56;

export interface LiveTraceConfig {
  readonly trace: EditTrace;
  readonly cooldownsMs: readonly number[];
  readonly quietMs: number;
  /** The file every content id is a variant of. */
  readonly fixture: LiveFixture;
  readonly client: UsageClient;
  readonly budget: { readonly requests: number };
  readonly clock: Clock;
  readonly monotonic: () => number;
  readonly environment: LiveEnvironment;
  readonly runId: string;
  /** How long to wait for the last result after the last edit before giving up. */
  readonly settleMs?: number;
  readonly log?: (line: string) => void;
}

export interface LiveTraceRun {
  readonly cooldownMs: number;
  readonly calls: number;
  readonly requests: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /** Each call's detector time, in start order. */
  readonly detectorMs: readonly number[];
  readonly pauses: readonly PauseResult[];
  readonly served: number;
  readonly medianToCurrentMs: number | null;
  readonly worstToCurrentMs: number | null;
  /** The run ended before every result arrived. */
  readonly incomplete: boolean;
}

export interface LiveTraceResult {
  readonly environment: LiveEnvironment;
  readonly trace: string;
  readonly fixture: string;
  readonly constructs: number;
  readonly quietMs: number;
  readonly budget: { readonly requests: number };
  readonly used: { readonly requests: number };
  readonly runs: readonly LiveTraceRun[];
  readonly stoppedBy?: StopReason;
}

const DEFAULT_SETTLE_MS = 120_000;
const W = 'file:///measurement';

const TRIGGER: Readonly<Record<TraceEventKind, 'open' | 'edit' | 'save'>> = {
  open: 'open',
  edit: 'edit',
  save: 'save',
  'undo-to': 'edit',
};

/** The fixture with a marker per content id: distinct per id, and an undo restores the hash. */
function contentOf(
  fixture: LiveFixture,
  runId: string,
  contentId: string,
): string {
  return `${fixture.content}\n// card 15A live trace ${runId} ${contentId}\n`;
}

/** Runs the trace once per cooldown, in order, stopping early on any stop rule. */
export async function runLiveTraces(
  config: LiveTraceConfig,
): Promise<LiveTraceResult> {
  const { budget } = config;
  if (
    !Number.isInteger(budget.requests) ||
    budget.requests < 1 ||
    budget.requests > MAX_TRACE_BUDGET
  ) {
    throw new Error(`live trace budget must be 1–${MAX_TRACE_BUDGET} requests`);
  }
  const enumeration = await enumerateConstructs(
    config.fixture.content,
    config.fixture.name,
    'java',
  );
  if (!enumeration.ok) {
    throw new Error('the Java parser is unavailable; run npm run compile');
  }
  if (enumeration.hasSyntaxErrors || enumeration.constructs.length === 0) {
    throw new Error(
      `fixture ${config.fixture.name} must parse cleanly with ≥1 type`,
    );
  }
  const constructs = enumeration.constructs.length;
  const perCall = constructs * REQUESTS_PER_CONSTRUCT;
  const log = config.log ?? (() => {});
  const { client, state } = createBudgetClient(config.client, budget.requests);

  const runs: LiveTraceRun[] = [];
  let stoppedBy: StopReason | undefined;
  for (const cooldownMs of config.cooldownsMs) {
    if (state.sent + perCall > budget.requests) {
      stoppedBy = 'budget';
      break;
    }
    const runId = `${config.runId}-cd${cooldownMs}`;
    const outcome = await runOnce(
      config,
      cooldownMs,
      runId,
      perCall,
      client,
      state,
      log,
    );
    runs.push(outcome.run);
    if (outcome.stoppedBy !== undefined) {
      stoppedBy = outcome.stoppedBy;
      break;
    }
    state.halted = false;
  }
  return {
    environment: config.environment,
    trace: config.trace.name,
    fixture: config.fixture.name,
    constructs,
    quietMs: config.quietMs,
    budget,
    used: { requests: state.sent },
    runs,
    ...(stoppedBy !== undefined && { stoppedBy }),
  };
}

async function runOnce(
  config: LiveTraceConfig,
  cooldownMs: number,
  runId: string,
  perCall: number,
  client: ReturnType<typeof createBudgetClient>['client'],
  state: ReturnType<typeof createBudgetClient>['state'],
  log: (line: string) => void,
): Promise<{ run: LiveTraceRun; stoppedBy?: StopReason }> {
  const { clock, trace, fixture } = config;
  const uri = `${W}/${fixture.name}`;
  const before = { ...state };
  const currents: CurrentResult[] = [];
  const startAt = clock.now();
  const at = (): number => clock.now() - startAt;
  let callStart = 0;
  let failuresInRow = 0;
  let stoppedBy: StopReason | undefined;
  let finish: (incomplete: boolean) => void = () => {};
  const finished = new Promise<boolean>((resolve) => {
    finish = resolve;
  });

  const timeline = new RequestTimeline({ now: config.monotonic, log });
  let submittedAll = false;
  const checkIdle = (): void => {
    queueMicrotask(() => {
      const file = scheduler.fileState(W, uri);
      if (
        stoppedBy !== undefined ||
        (submittedAll &&
          file?.active === undefined &&
          file?.pending === undefined)
      ) {
        finish(false);
      }
    });
  };
  const observer: SchedulerObserver = {
    changed: (s) => timeline.changed(s),
    due: (s, wait) => timeline.due(s, wait),
    cacheHit: (s, wait, findings) => {
      timeline.cacheHit(s, wait, findings);
      currents.push({ sha8: s.sha8, atMs: at() });
      checkIdle();
    },
    slotWait: (s) => timeline.slotWait(s),
    started: (s, n) => {
      timeline.started(s, n);
      callStart = state.sent;
    },
    settled: (s, n, result) => {
      timeline.settled(s, n, result);
      const requests = state.sent - callStart;
      if (state.rateLimited) {
        stoppedBy = 'rate-limit';
      } else if (state.refused > before.refused) {
        stoppedBy = 'budget';
      } else if (result.ok && requests !== perCall) {
        stoppedBy = 'unexpected-count';
      } else {
        failuresInRow = result.ok ? 0 : failuresInRow + 1;
        if (failuresInRow >= 2) {
          stoppedBy = 'repeated-failures';
        }
      }
      if (stoppedBy !== undefined) {
        // Nothing more is sent, even a follow-up that starts before the run is torn down.
        state.halted = true;
      }
      checkIdle();
    },
  };

  const scheduler = new Scheduler({
    inner: { submit: () => undefined, closed: () => undefined },
    detector: new RealDetector({ client, adrsFor: () => [], clock }),
    cache: new ResultCache({ store: memoryStore(), now: () => clock.now() }),
    hash: sha256Hex,
    log,
    clock,
    quietMs: config.quietMs,
    cooldownMs,
    maxConcurrent: 1,
    observer,
    onSettled: (event) => {
      if (event.eligible) {
        currents.push({ sha8: event.contentHash.slice(0, 8), atMs: at() });
      }
    },
  });

  const handles: unknown[] = [];
  let version = 0;
  const events = [...trace.events].sort((a, b) => a.atMs - b.atMs);
  const lastAt = events.at(-1)?.atMs ?? 0;
  for (const [i, event] of events.entries()) {
    handles.push(
      clock.setTimeout(() => {
        if (stoppedBy !== undefined) {
          return;
        }
        if (event.kind !== 'save') {
          version++;
        }
        scheduler.submit({
          workspaceId: W,
          fileUri: uri,
          languageId: 'java',
          version,
          content: contentOf(fixture, runId, event.contentId),
          trigger: TRIGGER[event.kind],
          observedAt: clock.now(),
        });
        if (i === events.length - 1) {
          submittedAll = true;
          checkIdle();
        }
      }, event.atMs),
    );
  }
  handles.push(
    clock.setTimeout(
      () => finish(true),
      lastAt + (config.settleMs ?? DEFAULT_SETTLE_MS),
    ),
  );

  const incomplete = await finished;
  handles.forEach((handle) => clock.clearTimeout(handle));
  scheduler.dispose();

  const hash8 = (contentId: string): string =>
    sha256Hex(contentOf(fixture, runId, contentId)).slice(0, 8);
  const pauses: PauseResult[] = pausesOf(trace, hash8).map((pause) => {
    const hit = currents.find(
      (c) =>
        c.sha8 === pause.sha8 && c.atMs >= pause.atMs && c.atMs < pause.untilMs,
    );
    return {
      trace: trace.name,
      atMs: pause.atMs,
      toCurrentMs: hit === undefined ? null : hit.atMs - pause.atMs,
    };
  });
  const served = pauses
    .map((p) => p.toCurrentMs)
    .filter((ms): ms is number => ms !== null);
  const requests = timeline.records().filter((r) => r.kind === 'request');
  const usageSeen = state.usageReports > before.usageReports;
  const run: LiveTraceRun = {
    cooldownMs,
    calls: requests.length,
    requests: state.sent - before.sent,
    inputTokens: usageSeen ? state.inputTokens - before.inputTokens : null,
    outputTokens: usageSeen ? state.outputTokens - before.outputTokens : null,
    detectorMs: requests.map((r) => Math.round(r.detectorMs)),
    pauses,
    served: served.length,
    medianToCurrentMs: median(served),
    worstToCurrentMs: served.length === 0 ? null : Math.max(...served),
    incomplete: incomplete && stoppedBy === undefined,
  };
  log(
    `live trace ${trace.name} cooldown=${cooldownMs} calls=${run.calls} requests=${run.requests} served=${run.served}/${pauses.length}`,
  );
  return { run, ...(stoppedBy !== undefined && { stoppedBy }) };
}
