import type {
  CacheIdentity,
  CacheLookup,
  ResultCache,
} from '@/background/cache/resultCache';
import type {
  Detector,
  DetectorFinding,
  DetectorResult,
  SkipReason,
} from '@/background/detector/detector';
import type {
  FileClosedNotice,
  FileSnapshot,
  SnapshotSink,
} from '@/background/events/fileEvents';
import type { DependencyChange } from '@/background/imports/types';
import type { Clock } from '@/background/scheduler/clock';
import type {
  SchedulerObserver,
  TransitionSubject,
  WaitSplit,
} from '@/background/scheduler/timeline';
import { analysisFingerprint } from '@/context/dependencyContext/fingerprint';
import { type AnalysisMode, modeOfResult } from '@/comment/analysisMode';
import type { ContextSelection } from '@/context/dependencyContext/types';
import { CONTEXT_VERSION } from '@/context/dependencyContext/version';

/**
 * Card 06's quiet period after a file's last change. Kept at 3 s on card 15A: the replay shows
 * shorter values start calls mid-burst whose results are stale before they finish.
 */
export const DEFAULT_QUIET_MS = 3000;

/**
 * Card 07's cooldown after each detector completion. Lowered from 30 s to 10 s on card 15A
 * (proposed): fresher results for a background agent, cheap requests (about $0.0067 each), and
 * AI-assisted editing that writes in long bursts and then waits. Evidence and reasons:
 * `measurements/ba-15a-latency.md`, "Decision".
 */
export const DEFAULT_COOLDOWN_MS = 10_000;

/** Card 11's limit on background detector calls running at once, across all files. */
export const DEFAULT_MAX_CONCURRENT = 2;

/**
 * Card 22's fan-out bound: the most files one dependency change schedules (clarification Q2).
 * Twice `DEFAULT_MAX_CONCURRENT`, so one change fills both call slots and one more round; the
 * rest are decided at their next report.
 */
export const DEFAULT_MAX_FAN_OUT = 4;

/**
 * Node runs a timer with any longer delay after 1 ms, so a longer duration would make `wake`
 * reschedule itself in a tight loop.
 */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** One rule for every tunable duration, so a setting no timer can wait for fails loudly once. */
function durationOption(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > MAX_TIMER_MS) {
    throw new RangeError(
      `${name} must be between 0 and ${MAX_TIMER_MS} ms, got ${value}`,
    );
  }
  return value;
}

function fanOutOption(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`maxFanOut must be a whole number ≥ 1, got ${value}`);
  }
  return value;
}

function concurrencyOption(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      `maxConcurrent must be a non-negative integer, got ${value}`,
    );
  }
  return value;
}

/**
 * Card 15: whether a detector call may take a free slot now. The scheduler asks it right before
 * starting a call, after the cache lookup, so a cache answer never waits for it. Refused work
 * waits in the slot queue with no timer, and the queue drains again whenever `onChange` fires.
 */
export interface Admission {
  /** `undefined` admits; otherwise a short reason, logged as `waiting for live (<reason>)`. */
  refusal(): string | undefined;
  /** Returns the unsubscribe. */
  onChange(listener: () => void): () => void;
}

export interface SchedulerOptions {
  /** Card 02's logging sink; always called first, so its lines stay unchanged. */
  readonly inner: SnapshotSink;
  readonly detector: Detector;
  readonly cache: ResultCache;
  /** SHA-256 hex of the content; the composition root passes card 04's `sha256Hex`. */
  readonly hash: (content: string) => string;
  readonly log: (line: string) => void;
  /** The only source of time; the composition root binds the real one. */
  readonly clock: Clock;
  /** Quiet period after a file's last meaningful change (card 06); 0 starts work at once. */
  readonly quietMs?: number;
  /** Pause after each detector completion, success or failure (card 07); 0 disables it. */
  readonly cooldownMs?: number;
  /** Most detector calls running at once across all files (card 11); 0 = no limit. */
  readonly maxConcurrent?: number;
  /** Called once per released request, after its store; tests and the later display use it. */
  readonly onSettled?: (event: SettledRequest) => void;
  /**
   * Card 17: every successful result (after its store) and every cache hit, for the suggestion
   * store. Guarded like `onSettled`: a throwing listener is logged and ignored.
   */
  readonly onDelivery?: (delivery: DeliveredResult) => void;
  /**
   * Card 15A: told about every transition, for timing. Observe-only: its calls are guarded and
   * their results ignored, so no decision depends on it.
   */
  readonly observer?: SchedulerObserver;
  /** Card 15: asked before each call takes a slot; absent means every call is admitted. */
  readonly admission?: Admission;
  /**
   * Card 20: asked at every cache decision. A selection means the analysis carries one-hop
   * context: the cache is neither consulted nor written for it (until MFTC-21), and the
   * selection from the decision that starts the call goes into its input. Absent, or returning
   * `undefined`, every rule is unchanged.
   */
  readonly selectContext?: (
    snapshot: {
      readonly workspaceId: string;
      readonly fileUri: string;
      readonly contentHash: string;
    },
    /** `'protect'` only asks which identities a store must keep; it logs nothing. */
    purpose: 'decision' | 'protect',
  ) => ContextSelection | undefined;
  /**
   * Card 21 (constitution XI): while `waiting()`, a call that missed the cache doesn't start.
   * It waits in the slot queue, with no timer, and is decided again when `onChange` fires. Hits
   * are decided first, so they are never delayed.
   */
  readonly indexWait?: {
    waiting(): boolean;
    onChange(listener: () => void): () => void;
  };
  /** Card 22: the most files one dependency change schedules; the rest get a fresh look. */
  readonly maxFanOut?: number;
  /**
   * Card 25: whether one-hop context applies to a snapshot now. `'off'`: current-file scope.
   * `'index-behind'`: one-hop, but the index hasn't caught up with this content. Asked with the
   * selection, metadata only. Absent, context counts as requested exactly when a selection is made.
   */
  readonly contextStatus?: (snapshot: {
    readonly workspaceId: string;
    readonly fileUri: string;
    readonly contentHash: string;
  }) => ContextStatus;
}

/** Card 25: see `SchedulerOptions.contextStatus`. */
export type ContextStatus = 'off' | 'on' | 'index-behind';

/** Never carries file text, so it is safe to log or keep. */
/**
 * Card 17: a successful result or a cache hit, as the suggestion store receives it. Carries the
 * content it is for, held in memory only and never logged (constitution VI), so the store can work
 * out each finding's type. Delivered whether or not it is still current: the reader decides.
 */
export interface DeliveredResult {
  readonly workspaceId: string;
  readonly fileUri: string;
  readonly contentHash: string;
  readonly content: string;
  readonly detectorId: string;
  readonly detectorVersion: string;
  readonly findings: readonly DetectorFinding[];
  readonly source: 'detector' | 'cache';
  /**
   * Card 20: `true` when the analysis carried a one-hop selection, so the result is shown only
   * under one-hop scope. Absent on the single-file path; a cache hit never has one.
   */
  readonly withContext?: true;
  /**
   * Card 23: present exactly when `withContext` is `true`. A cache hit carries its decision's
   * fingerprint; a settled result the key it was stored under, or the decision's fingerprint when
   * it wasn't stored. The store shows it only while A's current fingerprint is the same.
   */
  readonly fingerprint?: string;
  /** Card 21: imported files the analysis couldn't read; such a result is never stored. */
  readonly unreadableDependencies?: number;
  /** Card 25: the analysis that produced it, fixed here and never read from settings later. */
  readonly mode: AnalysisMode;
}

export interface SettledRequest {
  readonly workspaceId: string;
  readonly fileUri: string;
  readonly version: number;
  readonly n: number;
  readonly contentHash: string;
  readonly detectorId: string;
  readonly detectorVersion: string;
  readonly result: DetectorResult;
  readonly stored: boolean;
  /** A success whose content and detector version still match the open file's latest snapshot. */
  readonly eligible: boolean;
}

export interface FileStateView {
  readonly active?: {
    readonly n: number;
    readonly version: number;
    readonly contentHash: string;
    readonly detectorVersion: string;
  };
  readonly pending?: {
    readonly version: number;
    readonly contentHash: string;
  };
  readonly latestHash: string;
  /** `observedAt` of the latest first report or meaningful change; repeats never move it. */
  readonly lastChangeAt: number;
  /**
   * While work is pending: when it may start, the later of `lastChangeAt` + the quiet period
   * and `lastSettledAt` + the cooldown (card 07).
   */
  readonly eligibleAt?: number;
  /**
   * While work is pending: which of the two deadlines sets `eligibleAt`, or `'slot'` when both
   * have passed and the work waits for a free call slot (card 11), or `'live'` when a slot is
   * free but the admission check refuses the call (card 15).
   */
  readonly waitingFor?: 'quiet' | 'cooldown' | 'slot' | 'live' | 'labeling';
  /**
   * `false` after close: while the closed file's request still runs, or (card 07) while its
   * cooldown does, so a reopen still waits for it. Closed files never receive results.
   */
  readonly open: boolean;
  /**
   * Card 15: content whose live analysis was interrupted on its one retry, kept until a new edit
   * or an explicit Enable or Retry.
   */
  readonly interrupted?: {
    readonly version: number;
    readonly contentHash: string;
  };
  readonly lastSettledAt?: number;
}

/**
 * Cumulative decision counts. "Pending" means work that can't start yet, for any of three
 * reasons: a request is running for the file, its quiet period hasn't passed (card 06), or its
 * cooldown hasn't (card 07). Read `fileState()` (`active`, `eligibleAt`, `waitingFor`) to tell
 * them apart.
 */
export interface SchedulerStats {
  readonly started: number;
  /**
   * Started requests the detector skipped without a call (card 14), so `started - skipped` is
   * the requests that did analyse. Counted when the skip settles.
   */
  readonly skipped: number;
  /**
   * Calls started for pending work when the file's running request settled: at once, or
   * (card 11) once a slot frees, if it went straight from that settlement into the slot queue.
   */
  readonly followUps: number;
  /** Repeats (card 05), idle or not. */
  readonly duplicates: number;
  /** Pending work created: behind a running request, inside a quiet period or a cooldown. */
  readonly pendingHeld: number;
  /** Pending work replaced by newer content, for any of those reasons. */
  readonly pendingReplaced: number;
  /** Pending work cleared by a change back to the running content. */
  readonly pendingCleared: number;
  /** Pending work dropped on close. */
  readonly pendingDropped: number;
  /** Due work that missed the cache and queued for a free call slot (card 11). */
  readonly slotWaits: number;
  /** Due work that missed the cache and queued because the admission check refused it (card 15). */
  readonly liveWaits: number;
}

/**
 * Card 23 (clarification Q3): what happened to dependency-triggered work, counted from 0 for the
 * scheduler's life. Work counts as dependency-triggered when card 22 made it pending, a fresh look
 * turned a report into it, or it was requeued after an `inputs-changed` skip of such work. Each
 * queued item ends in at most one of `cacheHits`, `calls` or `rechecked`, or in a skip for another
 * reason, counted only in `SchedulerStats.skipped`; an edit to A that replaces it ends it uncounted.
 */
export interface DependencyStats {
  /** Made pending by a dependency change, a fresh look, or a requeue after `rechecked`. */
  readonly queued: number;
  /** Files left out by card 22's fan-out bound, marked for a fresh look. */
  readonly capped: number;
  /** Decisions for such work the cache answered, with no detector call. */
  readonly cacheHits: number;
  /** Detector runs for such work that settled with something other than a skip. */
  readonly calls: number;
  /** Times such work waited in the slot queue: for a slot, for admission or for the index. */
  readonly held: number;
  /** Runs for such work that sent nothing because their inputs moved first. */
  readonly rechecked: number;
}

/**
 * A file's latest detector result or cache answer, as card 09's status page shows it. Whether
 * it is current is decided when read, never stored, so a result can't go stale unnoticed.
 */
export interface Latest {
  readonly source: 'detector' | 'cache';
  /** `false` only for a failed, cancelled, timed-out or skipped request. */
  readonly ok: boolean;
  readonly findings?: number;
  /** Card 14: set when the detector made no call on purpose; `ok` is then `false`. */
  readonly skipped?: SkipReason;
  /** Document version the outcome is for. */
  readonly version: number;
  /** Its content and detector version still match the open file. */
  readonly current: boolean;
  readonly at: number;
}

/** One row of `files()`: where the file is, its state, and its latest outcome. */
export interface FileStatus extends FileStateView {
  readonly workspaceId: string;
  readonly fileUri: string;
  readonly latest?: Latest;
  /** For a closed file kept only for its cooldown (card 07): when that record expires. */
  readonly keptUntil?: number;
}

interface LastOutcome {
  readonly source: 'detector' | 'cache';
  readonly ok: boolean;
  readonly findings?: number;
  readonly skipped?: SkipReason;
  readonly version: number;
  readonly contentHash: string;
  readonly detectorVersion: string;
  readonly at: number;
}

interface ActiveRequest {
  readonly n: number;
  /** Card 15: this run is the one retry after the live gate interrupted the content. */
  readonly liveRetry?: boolean;
  readonly snapshot: FileSnapshot;
  readonly contentHash: string;
  readonly detectorVersion: string;
  readonly controller: AbortController;
  /** Card 20: the one-hop selection the call carries, with its fingerprint (card 21). */
  readonly dependencies?: ContextSelection;
  /** Card 21: this run re-decides content whose dependency changed under its first run. */
  readonly dependencyRetry?: true;
  /** Card 23: started from dependency-triggered work; drives `dependencyStats()` at settle. */
  readonly dependencyTriggered?: true;
  /** Card 25: one-hop context applied at the decision that started it; names a single-file mode. */
  readonly contextRequested: boolean;
}

interface PendingSnapshot {
  /** Card 15: kept after the live gate interrupted it; its next run is its one retry. */
  readonly liveRetry?: boolean;
  /** Card 21: queued again once because a dependency changed under its run. */
  readonly dependencyRetry?: true;
  /**
   * Card 22: made pending because a file it imports changed. Card 23: also set on a fresh-look
   * report and on the requeue after an `inputs-changed` skip of such work; counted, never timed.
   */
  readonly dependencyChange?: true;
  readonly snapshot: FileSnapshot;
  readonly contentHash: string;
  /** Detector version when it was observed: the same content under another version is new work. */
  readonly detectorVersion: string;
}

/** The file's single scheduled check; `token` tells a superseded callback apart from the current one. */
interface Wakeup {
  readonly token: number;
  readonly handle: unknown;
  readonly due: number;
}

interface FileState {
  readonly key: string;
  readonly workspaceId: string;
  readonly fileUri: string;
  active?: ActiveRequest;
  pending?: PendingSnapshot;
  /** Only while pending work waits for a deadline still ahead (card 06). */
  wakeup?: Wakeup;
  latestHash: string;
  /** Detector version when `latestHash` was observed; a new version makes old content new work. */
  latestDetectorVersion: string;
  /**
   * `observedAt` of the latest first report or meaningful change; card 06 debounces from it.
   * Card 22: a relevant change to an imported file moves it too.
   */
  lastChangeAt: number;
  open: boolean;
  /** Card 22: the newest snapshot while open, repeats included; what a dependency change re-queues. */
  latestSnapshot?: FileSnapshot;
  /** Card 22: `observedAt` of the latest report of any kind; orders a capped fan-out. */
  lastReportAt: number;
  /** Card 22: the key of the latest cache decision or stored result, to tell a relevant change. */
  lastKey?: string;
  /** Card 22: left out by the fan-out bound; the next report is decided as a change. */
  freshLook?: true;
  lastSettledAt?: number;
  /** For card 09's status page; set on every settle and every cache hit. */
  lastOutcome?: LastOutcome;
  /** Only in the slot queue: due, missed the cache, waiting for a free call slot (card 11). */
  slotWait?: SlotWait;
  /**
   * Card 15: content whose live analysis was interrupted again on its one retry. Kept, not
   * queued, until a new edit or an explicit Enable or Retry (`requeueInterrupted`).
   */
  interrupted?: PendingSnapshot;
}

/** Why a file is in the slot queue, carried to the check made when a slot frees (card 11). */
interface SlotWait {
  /** Queued straight from its own request's settlement, so it counts as a follow-up on start. */
  followUp: boolean;
  /** The lookup that queued the current pending work; its miss is already counted. */
  missedHash: string;
  missedVersion: string;
}

/** JSON encoding keeps two URIs from colliding the way plain concatenation could. */
function keyOf(workspaceId: string, fileUri: string): string {
  return JSON.stringify([workspaceId, fileUri]);
}

const iso = (ms: number): string => new Date(ms).toISOString();

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeOutcome(result: DetectorResult): string {
  if (result.ok) {
    return `done ${result.output.findings.length} findings`;
  }
  const { failure } = result;
  switch (failure.kind) {
    case 'failed':
      return `failed: ${failure.message}`;
    case 'skipped':
      return `skipped: ${failure.reason.split('-').join(' ')}`;
    case 'timeout':
    case 'cancelled':
      return failure.kind;
  }
}

/** Card 14: a deliberate skip made no call, so it is not a completion (rule 10). */
function skipReasonOf(result: DetectorResult): SkipReason | undefined {
  return !result.ok && result.failure.kind === 'skipped'
    ? result.failure.reason
    : undefined;
}

function describeMiss(lookup: Exclude<CacheLookup, { hit: true }>): string {
  switch (lookup.reason) {
    case 'absent':
    case 'unreadable':
      return lookup.reason;
    case 'content-changed':
      return 'content changed';
    case 'error':
      return `error: ${lookup.message}`;
  }
}

/**
 * The single owner of per-file Background Agent state (ARCHITECTURE.md). Card 08 adds in-flight
 * deduplication: at most one detector request per file, with the latest different content kept
 * as pending. Card 05 makes repeats of a file's latest content observation only, whether or not
 * a request is running. Card 06 makes pending work wait for a quiet period after the last
 * meaningful change, with at most one wake-up per file. Card 07 adds a cooldown after every
 * detector completion to the same deadline, and keeps a closed file's state while it runs.
 * Card 09 adds read-only `files()` and `onChange` for the status page. Never logs file text or
 * findings.
 */
export class Scheduler implements SnapshotSink {
  private readonly inner: SnapshotSink;
  private readonly detector: Detector;
  private readonly cache: ResultCache;
  private readonly hash: (content: string) => string;
  private readonly log: (line: string) => void;
  private readonly clock: Clock;
  private readonly quietMs: number;
  private readonly cooldownMs: number;
  private readonly maxConcurrent: number;
  private readonly maxFanOut: number;
  private readonly onSettled?: (event: SettledRequest) => void;
  private readonly onDelivery?: (delivery: DeliveredResult) => void;
  private readonly selectContext: SchedulerOptions['selectContext'];
  private readonly contextStatus: SchedulerOptions['contextStatus'];
  private readonly indexWait: SchedulerOptions['indexWait'];
  private readonly stopIndexWait?: () => void;
  private readonly observer?: SchedulerObserver;
  private readonly admission?: Admission;
  private readonly stopAdmission?: () => void;
  private readonly states = new Map<string, FileState>();
  /** Card 17: files with pending previews; their background analysis waits. */
  private readonly held = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private notifyQueued = false;
  private readonly counts: Record<keyof SchedulerStats, number> = {
    started: 0,
    skipped: 0,
    followUps: 0,
    duplicates: 0,
    pendingHeld: 0,
    pendingReplaced: 0,
    pendingCleared: 0,
    pendingDropped: 0,
    slotWaits: 0,
    liveWaits: 0,
  };
  private readonly dependencyCounts: Record<keyof DependencyStats, number> = {
    queued: 0,
    capped: 0,
    cacheHits: 0,
    calls: 0,
    held: 0,
    rechecked: 0,
  };
  private runningCount = 0;
  /** Files whose due work waits for a free slot, oldest first (card 11). */
  private slotQueue: FileState[] = [];
  private requests = 0;
  private wakeups = 0;
  private disposed = false;

  constructor(options: SchedulerOptions) {
    this.inner = options.inner;
    this.detector = options.detector;
    this.cache = options.cache;
    this.hash = options.hash;
    this.log = options.log;
    this.clock = options.clock;
    this.quietMs = durationOption(
      'quietMs',
      options.quietMs ?? DEFAULT_QUIET_MS,
    );
    this.cooldownMs = durationOption(
      'cooldownMs',
      options.cooldownMs ?? DEFAULT_COOLDOWN_MS,
    );
    this.maxConcurrent = concurrencyOption(
      options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
    );
    this.maxFanOut = fanOutOption(options.maxFanOut ?? DEFAULT_MAX_FAN_OUT);
    this.onSettled = options.onSettled;
    this.onDelivery = options.onDelivery;
    this.selectContext = options.selectContext;
    this.contextStatus = options.contextStatus;
    this.indexWait = options.indexWait;
    this.stopIndexWait = this.indexWait?.onChange(() => {
      if (!this.disposed) {
        this.drain();
      }
    });
    this.observer = options.observer;
    this.admission = options.admission;
    this.stopAdmission = this.admission?.onChange(() => {
      if (!this.disposed) {
        this.drain();
      }
    });
  }

  submit(snapshot: FileSnapshot): void {
    if (this.disposed) {
      return;
    }
    this.inner.submit(snapshot);
    const contentHash = this.hash(snapshot.content);
    const detectorVersion = this.detector.version;
    const key = keyOf(snapshot.workspaceId, snapshot.fileUri);
    let item: PendingSnapshot = { snapshot, contentHash, detectorVersion };
    let state = this.states.get(key);
    // A closed file's state survives only until its request settles, so a reopen is a first
    // report rather than a repeat.
    if (
      state?.open === true &&
      contentHash === state.latestHash &&
      detectorVersion === state.latestDetectorVersion
    ) {
      state.latestSnapshot = snapshot;
      state.lastReportAt = snapshot.observedAt;
      if (state.freshLook !== true) {
        this.repeat(state, item);
        return;
      }
      // Card 22 (clarification Q1): left out by a fan-out bound, so this report, even an
      // activation or an unchanged save, is decided as a change. Card 23: it is still the
      // dependency's work, so it is counted as such.
      item = { ...item, dependencyChange: true };
      this.dependencyCounts.queued++;
      this.line(`fresh look ${this.suffix(item)}`);
    }
    if (state === undefined) {
      state = {
        key,
        workspaceId: snapshot.workspaceId,
        fileUri: snapshot.fileUri,
        latestHash: contentHash,
        latestDetectorVersion: detectorVersion,
        lastChangeAt: snapshot.observedAt,
        open: true,
        latestSnapshot: snapshot,
        lastReportAt: snapshot.observedAt,
      };
      this.states.set(key, state);
    } else {
      state.latestHash = contentHash;
      // New content supersedes anything kept from an interrupted run.
      state.interrupted = undefined;
      state.latestDetectorVersion = detectorVersion;
      state.lastChangeAt = snapshot.observedAt;
      state.open = true;
      state.latestSnapshot = snapshot;
      state.lastReportAt = snapshot.observedAt;
      state.freshLook = undefined;
    }
    const subject = this.subjectOf(state, item);
    this.observe((o) => o.changed?.(subject));
    if (
      state.active === undefined &&
      !this.held.has(key) &&
      this.isDue(state)
    ) {
      if (state.pending !== undefined) {
        // Superseded by this snapshot, which starts now instead.
        state.pending = undefined;
        this.cancelWakeup(state);
      }
      this.dispatch(state, item);
    } else {
      this.hold(state, state.active, item);
    }
  }

  closed(notice: FileClosedNotice): void {
    if (this.disposed) {
      return;
    }
    this.inner.closed(notice);
    // Closes are rare, so they also clear out closed files whose cooldown has since expired.
    for (const other of this.states.values()) {
      this.forgetIfClosed(other);
    }
    const state = this.states.get(keyOf(notice.workspaceId, notice.fileUri));
    if (state === undefined) {
      return;
    }
    if (state.pending !== undefined) {
      this.counts.pendingDropped++;
      this.line(`pending dropped (closed) ${this.suffix(state.pending)}`);
      state.pending = undefined;
    }
    this.dequeue(state);
    this.cancelWakeup(state);
    state.interrupted = undefined;
    state.open = false;
    state.latestSnapshot = undefined;
    state.freshLook = undefined;
    // An active request is left to finish: a success is still worth caching for a reopen.
    this.forgetIfClosed(state);
    // A close with nothing pending logs no decision, but the file did change (PR #12 review).
    this.changed();
  }

  dispose(): void {
    this.disposed = true;
    this.stopAdmission?.();
    this.stopIndexWait?.();
    this.listeners.clear();
    for (const state of this.states.values()) {
      this.cancelWakeup(state);
      state.active?.controller.abort();
    }
    this.states.clear();
    this.slotQueue = [];
    this.held.clear();
    this.runningCount = 0;
  }

  /**
   * Card 22 (constitution XIII): the index reports that an applied update may affect these open
   * files. The assembly calls this only under one-hop scope. Each open file is decided here:
   * - with pending work, its quiet period counts from the change and nothing else moves;
   * - otherwise, it is relevant only if its current fingerprint differs from its latest work's;
   * - at most `maxFanOut` relevant files are made pending, most recently reported first, and the
   *   rest are marked for a fresh look at their next report (clarifications Q1–Q3).
   * A running request is never cancelled; every limit and the cache recheck still apply.
   */
  dependenciesChanged(change: DependencyChange): void {
    if (this.disposed) {
      return;
    }
    const named = new Set(change.dependents);
    const moved: FileState[] = [];
    const relevant: FileState[] = [];
    for (const state of this.states.values()) {
      if (
        !state.open ||
        state.latestSnapshot === undefined ||
        !named.has(state.fileUri)
      ) {
        continue;
      }
      if (state.pending !== undefined) {
        moved.push(state);
        continue;
      }
      const latest =
        state.active === undefined
          ? state.lastKey
          : (state.active.dependencies?.fingerprint ??
            state.active.contentHash);
      if (
        latest === undefined ||
        this.currentKey(state, state.latestHash) !== latest
      ) {
        relevant.push(state);
      }
    }
    if (moved.length === 0 && relevant.length === 0) {
      return;
    }
    relevant.sort(
      (a, b) =>
        b.lastReportAt - a.lastReportAt ||
        (a.fileUri < b.fileUri ? -1 : a.fileUri > b.fileUri ? 1 : 0),
    );
    const scheduled = relevant.slice(0, this.maxFanOut);
    const capped = relevant.slice(this.maxFanOut);
    this.line(
      `dependency changed ${change.changed}: relevant=${moved.length + relevant.length} scheduled=${scheduled.length} capped=${capped.length}`,
    );
    for (const state of moved) {
      this.moveForDependency(state, change.observedAt);
    }
    for (const state of scheduled) {
      this.triggerForDependency(state, change.observedAt);
    }
    for (const state of capped) {
      state.freshLook = true;
      this.dependencyCounts.capped++;
      this.line(`fan-out capped ${this.latestSuffix(state)}`);
    }
    this.changed();
  }

  /** The key a cache decision for this content would use now: its fingerprint, or its hash. */
  private currentKey(state: FileState, contentHash: string): string {
    return (
      this.selectContext?.(
        { workspaceId: state.workspaceId, fileUri: state.fileUri, contentHash },
        'protect',
      )?.fingerprint ?? contentHash
    );
  }

  private latestSuffix(state: FileState): string {
    const snapshot = state.latestSnapshot;
    return snapshot === undefined
      ? state.fileUri
      : this.suffix({
          snapshot,
          contentHash: state.latestHash,
          detectorVersion: state.latestDetectorVersion,
        });
  }

  /** Pending work already covers the change; only its quiet period moves (FR-005). */
  private moveForDependency(state: FileState, observedAt: number): void {
    const pending = state.pending;
    if (pending === undefined) {
      return;
    }
    state.lastChangeAt = Math.max(state.lastChangeAt, observedAt);
    if (state.active === undefined) {
      this.advance(state);
    } else if (this.isDue(state)) {
      this.cancelWakeup(state);
    } else {
      this.ensureWakeup(state, pending);
    }
  }

  /** The file's latest content becomes its pending work, as if it changed when B did (FR-007). */
  private triggerForDependency(state: FileState, observedAt: number): void {
    const snapshot = state.latestSnapshot;
    if (snapshot === undefined) {
      return;
    }
    const item: PendingSnapshot = {
      snapshot,
      contentHash: state.latestHash,
      detectorVersion: state.latestDetectorVersion,
      dependencyChange: true,
    };
    state.lastChangeAt = Math.max(state.lastChangeAt, observedAt);
    // A dependency change is a new trigger, as an edit is (research R8).
    state.interrupted = undefined;
    state.freshLook = undefined;
    const subject = this.subjectOf(state, item);
    this.observe((o) => o.changed?.(subject));
    this.counts.pendingHeld++;
    this.dependencyCounts.queued++;
    this.line(`pending (dependency changed) ${this.suffix(item)}`);
    state.pending = item;
    if (state.active === undefined) {
      this.advance(state);
    } else if (this.isDue(state)) {
      // The running request's settlement starts this work.
      this.cancelWakeup(state);
    } else {
      this.ensureWakeup(state, item);
    }
  }

  /**
   * Card 17: the file has pending previews, whose inserted text changes it. Until released, its
   * reports still update the latest and pending content, but nothing is analysed and no wake-up
   * is set. A request already running finishes. Idempotent; `releaseFromLabeling` ends it.
   */
  holdForLabeling(workspaceId: string, fileUri: string): void {
    const key = keyOf(workspaceId, fileUri);
    if (this.disposed || this.held.has(key)) {
      return;
    }
    this.held.add(key);
    const state = this.states.get(key);
    if (state !== undefined) {
      this.cancelWakeup(state);
      this.dequeue(state);
    }
    this.line(`held for labeling ${fileUri}`);
  }

  /**
   * Card 17: the file's last pending preview was resolved. Its latest pending content, if any,
   * goes on once, through the quiet period, cooldown, cache and admission as usual. Idempotent.
   *
   * The quiet period restarts here: Dismiss resolves a preview before its text is deleted, so
   * the edit that removes it arrives just after, and only that final content is analysed.
   */
  releaseFromLabeling(workspaceId: string, fileUri: string): void {
    const key = keyOf(workspaceId, fileUri);
    if (this.disposed || !this.held.delete(key)) {
      return;
    }
    this.line(`released from labeling ${fileUri}`);
    const state = this.states.get(key);
    if (state !== undefined) {
      state.lastChangeAt = Math.max(state.lastChangeAt, this.clock.now());
      this.advance(state);
    }
  }

  /**
   * Card 15: an explicit engineer action (Enable or Retry live analysis) re-arms every open file
   * whose live analysis was interrupted twice: its kept content gets one more retry, through the
   * usual quiet period, cooldown, cache and admission. A new edit does the same on its own.
   */
  requeueInterrupted(): void {
    if (this.disposed) {
      return;
    }
    for (const state of this.states.values()) {
      const kept = state.interrupted;
      if (
        kept === undefined ||
        !state.open ||
        state.active !== undefined ||
        state.pending !== undefined
      ) {
        continue;
      }
      state.interrupted = undefined;
      state.pending = { ...kept, liveRetry: true };
      this.line(`pending re-armed (retry live) ${this.suffix(kept)}`);
      this.advance(state);
    }
  }

  fileState(workspaceId: string, fileUri: string): FileStateView | undefined {
    const key = keyOf(workspaceId, fileUri);
    const kept = this.states.get(key);
    // A closed file kept for its cooldown has no timer to drop it, so expiry is checked here too.
    if (kept !== undefined) {
      this.forgetIfClosed(kept);
    }
    const state = this.states.get(key);
    return state === undefined ? undefined : this.viewOf(state);
  }

  /**
   * Every tracked file, sorted, for card 09's status page. Like `fileState()`, it applies the
   * rules as they stand now: expired kept records are dropped first, and `latest.current` is
   * worked out here rather than stored.
   */
  files(): readonly FileStatus[] {
    for (const state of this.states.values()) {
      this.forgetIfClosed(state);
    }
    const rows = [...this.states.values()]
      .sort(
        (a, b) =>
          a.workspaceId.localeCompare(b.workspaceId) ||
          a.fileUri.localeCompare(b.fileUri),
      )
      .map((state) => this.statusOf(state));
    return Object.freeze(rows);
  }

  /**
   * Called once after any burst of decisions, never during one, so a slow or throwing listener
   * can't delay scheduling or see a half-made change (constitution VIII). Read the new state
   * through `files()` or `stats()`. Returns the unsubscribe.
   */
  onChange(listener: () => void): () => void {
    if (this.disposed) {
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private statusOf(state: FileState): FileStatus {
    const outcome = state.lastOutcome;
    const latest: Latest | undefined = outcome && {
      source: outcome.source,
      ok: outcome.ok,
      ...(outcome.findings !== undefined && { findings: outcome.findings }),
      ...(outcome.skipped !== undefined && { skipped: outcome.skipped }),
      version: outcome.version,
      current:
        outcome.contentHash === state.latestHash &&
        outcome.detectorVersion === this.detector.version &&
        state.open,
      at: outcome.at,
    };
    const kept =
      !state.open && state.active === undefined && state.pending === undefined
        ? this.cooldownDeadline(state)
        : undefined;
    return Object.freeze({
      workspaceId: state.workspaceId,
      fileUri: state.fileUri,
      ...this.viewOf(state),
      ...(latest && { latest: Object.freeze(latest) }),
      ...(kept !== undefined && { keptUntil: kept }),
    });
  }

  private viewOf(state: FileState): FileStateView {
    const { active, pending } = state;
    return Object.freeze({
      ...(active && {
        active: Object.freeze({
          n: active.n,
          version: active.snapshot.version,
          contentHash: active.contentHash,
          detectorVersion: active.detectorVersion,
        }),
      }),
      ...(pending && {
        pending: Object.freeze({
          version: pending.snapshot.version,
          contentHash: pending.contentHash,
        }),
      }),
      latestHash: state.latestHash,
      lastChangeAt: state.lastChangeAt,
      ...(pending && {
        eligibleAt: this.eligibleAt(state),
        waitingFor: this.held.has(state.key)
          ? 'labeling'
          : state.slotWait !== undefined
            ? this.queueReason()
            : this.waitingFor(state),
      }),
      open: state.open,
      ...(state.interrupted && {
        interrupted: Object.freeze({
          version: state.interrupted.snapshot.version,
          contentHash: state.interrupted.contentHash,
        }),
      }),
      ...(state.lastSettledAt !== undefined && {
        lastSettledAt: state.lastSettledAt,
      }),
    });
  }

  stats(): SchedulerStats {
    return Object.freeze({ ...this.counts });
  }

  /** Card 23: read-only counts for dependency-triggered work; see `DependencyStats`. */
  dependencyStats(): DependencyStats {
    return Object.freeze({ ...this.dependencyCounts });
  }

  /** Detector calls started and not yet settled, across all files (card 11). */
  running(): number {
    return this.runningCount;
  }

  /** Files currently holding a not-yet-started snapshot; never more than one each. */
  pendingCount(): number {
    let count = 0;
    for (const state of this.states.values()) {
      if (state.pending !== undefined) {
        count++;
      }
    }
    return count;
  }

  /**
   * The contents whose cached results a store must not evict (card 16A): the file's latest
   * snapshot and its pending work. A closed file has nothing current to keep.
   */
  /**
   * Card 16A, extended on card 21: the identities a store must not evict, the file's current and
   * pending content. Each is protected by its content hash (its single-file entry) and, under
   * one-hop scope, by the fingerprint its selection gives now (its context entry).
   */
  private protectedKeys(state: FileState): string[] {
    if (!state.open) {
      return [];
    }
    const keys = new Set<string>();
    const contents = new Set([state.latestHash]);
    if (state.pending !== undefined) {
      contents.add(state.pending.contentHash);
    }
    for (const contentHash of contents) {
      keys.add(contentHash);
      const selection = this.selectContext?.(
        { workspaceId: state.workspaceId, fileUri: state.fileUri, contentHash },
        'protect',
      );
      if (selection !== undefined) {
        keys.add(selection.fingerprint);
      }
    }
    return [...keys];
  }

  /**
   * Card 21: `contentHash` holds the analysis fingerprint, which is the content hash itself for a
   * single-file analysis, so single-file keys are what they always were.
   */
  private identityOf(
    item: PendingSnapshot,
    detectorVersion = this.detector.version,
    fingerprint?: string,
  ): CacheIdentity {
    return {
      workspaceId: item.snapshot.workspaceId,
      fileUri: item.snapshot.fileUri,
      contentHash: fingerprint ?? item.contentHash,
      detectorId: this.detector.id,
      detectorVersion,
    };
  }

  /** Lines about a running or settled request pass the version it ran under (card 11). */
  private suffix(
    item: PendingSnapshot,
    detectorVersion = this.detector.version,
    selection?: ContextSelection,
    key = selection?.fingerprint,
  ): string {
    const { snapshot, contentHash } = item;
    // Card 21: an analysis with context names its selected count and fingerprint, never a file.
    const deps =
      selection === undefined || key === undefined
        ? ''
        : ` deps=${selection.candidates.length} fp ${key.slice(0, 8)}`;
    return `v${snapshot.version} sha ${contentHash.slice(0, 8)}${deps} ${this.detector.id}@${detectorVersion} ${snapshot.fileUri}`;
  }

  /** Every decision is logged here, so this is also the one place that marks a change. */
  private line(text: string): void {
    this.log(`${iso(this.clock.now())} ${text}`);
    this.changed();
  }

  /** Batches a burst of decisions into one notification, delivered after the burst. */
  private changed(): void {
    if (this.notifyQueued || this.listeners.size === 0) {
      return;
    }
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      if (this.disposed) {
        return;
      }
      for (const listener of [...this.listeners]) {
        try {
          listener();
        } catch (error) {
          // Logged past `line()`, so a listener that always throws can't re-arm the flush.
          this.log(
            `${iso(this.clock.now())} status listener error: ${messageOf(error)}`,
          );
        }
      }
    });
  }

  /** Card 15A: an observer that throws is its own problem; the scheduler carries on. */
  private observe(call: (observer: SchedulerObserver) => void): void {
    if (this.observer === undefined) {
      return;
    }
    try {
      call(this.observer);
    } catch {
      // Observe-only: nothing here may change a decision, not even a failure.
    }
  }

  private subjectOf(
    state: FileState,
    item: {
      readonly snapshot: FileSnapshot;
      readonly contentHash: string;
      readonly detectorVersion: string;
    },
  ): TransitionSubject {
    return {
      key: state.key,
      fileUri: state.fileUri,
      version: item.snapshot.version,
      sha8: item.contentHash.slice(0, 8),
      detector: `${this.detector.id}@${item.detectorVersion}`,
    };
  }

  /**
   * Card 15A: how long the file's current work has waited since its last change, split by what
   * held it: the quiet period; the file's own running request, if one settled after the change
   * (only one runs per file, so it was running when the change came); the cooldown that
   * followed; and anything left, which is the host being late to run the wake-up.
   */
  private waitSplit(state: FileState): WaitSplit {
    const now = this.clock.now();
    const total = Math.max(0, now - state.lastChangeAt);
    const quietMs = this.quietMs === 0 ? 0 : Math.min(total, this.quietMs);
    const quietEnd = state.lastChangeAt + quietMs;
    const settledAt = state.lastSettledAt;
    const inFlightMs =
      settledAt !== undefined && settledAt > quietEnd
        ? Math.min(now, settledAt) - quietEnd
        : 0;
    const cooldownEnd = this.cooldownDeadline(state);
    let cooldownMs = 0;
    if (
      this.cooldownMs > 0 &&
      cooldownEnd !== undefined &&
      settledAt !== undefined
    ) {
      const from = Math.max(quietEnd, settledAt);
      cooldownMs = Math.max(0, Math.min(now, cooldownEnd) - from);
    }
    const lateMs = Math.max(0, total - quietMs - inFlightMs - cooldownMs);
    return { quietMs, cooldownMs, inFlightMs, lateMs };
  }

  private quietDeadline(state: FileState): number {
    return state.lastChangeAt + this.quietMs;
  }

  /** Only after a completion (card 07); a cache hit is never one, so it never cools a file. */
  private cooldownDeadline(state: FileState): number | undefined {
    return state.lastSettledAt === undefined
      ? undefined
      : state.lastSettledAt + this.cooldownMs;
  }

  /**
   * When the file's pending work may start: the later of the quiet-period and cooldown
   * deadlines. Every timing rule lives here and in `isDue`, nowhere else.
   */
  private eligibleAt(state: FileState): number {
    return Math.max(
      this.quietDeadline(state),
      this.cooldownDeadline(state) ?? -Infinity,
    );
  }

  /*
   * A deadline whose setting is 0 never makes work wait, whatever the timestamps say; that
   * keeps earlier cards' behaviour exact (card 06 FR-010, card 07 FR-011).
   */
  private isQuiet(state: FileState): boolean {
    return this.quietMs === 0 || this.quietDeadline(state) <= this.clock.now();
  }

  private isCooled(state: FileState): boolean {
    const cooldown = this.cooldownDeadline(state);
    return (
      this.cooldownMs === 0 ||
      cooldown === undefined ||
      cooldown <= this.clock.now()
    );
  }

  /** Whether a detector call may start: past both deadlines. */
  private isDue(state: FileState): boolean {
    return this.isQuiet(state) && this.isCooled(state);
  }

  /**
   * When pending work can next move on: its quiet deadline, when the cache gets to answer, then
   * `eligibleAt`, when a call may start. The wake-up is always set for this time.
   */
  private nextCheckAt(state: FileState): number {
    return this.isQuiet(state)
      ? this.eligibleAt(state)
      : this.quietDeadline(state);
  }

  /** Which deadline sets `eligibleAt`: what card 09's status page shows as the waiting reason. */
  private waitingFor(state: FileState): 'quiet' | 'cooldown' {
    const cooldown = this.cooldownDeadline(state);
    return this.cooldownMs > 0 &&
      cooldown !== undefined &&
      cooldown > this.quietDeadline(state)
      ? 'cooldown'
      : 'quiet';
  }

  /**
   * A closed file with nothing running or waiting is forgotten, except while its cooldown runs:
   * closing and reopening a tab must not bypass the limit on calls (card 07 FR-016). The kept
   * state holds no timer, so an expired one goes on the next close or report.
   */
  private forgetIfClosed(state: FileState): void {
    if (
      state.open ||
      state.active !== undefined ||
      state.pending !== undefined
    ) {
      return;
    }
    const cooldown = this.cooldownDeadline(state);
    const coolingDown =
      this.cooldownMs > 0 &&
      cooldown !== undefined &&
      cooldown > this.clock.now();
    if (!coolingDown) {
      this.states.delete(state.key);
      // Also reached from reads such as `files()`: one extra render, and then nothing to drop.
      this.changed();
    }
  }

  /** At most one wake-up per file: a new deadline replaces the old timer rather than adding one. */
  private schedule(state: FileState, item: PendingSnapshot): void {
    this.cancelWakeup(state);
    const due = this.nextCheckAt(state);
    const token = ++this.wakeups;
    const handle = this.clock.setTimeout(
      () => this.wake(state, token),
      Math.max(0, due - this.clock.now()),
    );
    state.wakeup = { token, handle, due };
    // Names what the wake-up waits for: the quiet period first, then the cooldown.
    const reason = this.isQuiet(state) ? 'cooldown' : 'quiet';
    this.line(`${reason} until ${iso(due)} ${this.suffix(item)}`);
  }

  /** Keeps the file's one wake-up on its next check, rescheduling only when that moved. */
  private ensureWakeup(state: FileState, item: PendingSnapshot): void {
    if (state.wakeup?.due !== this.nextCheckAt(state)) {
      this.schedule(state, item);
    }
  }

  /**
   * Moves an idle file's pending work on, and reports whether a call started. Once the quiet
   * period has passed the cache answers at once: a hit costs no detector call, so the cooldown,
   * which limits calls, doesn't hold it back. A miss waits out the cooldown, and `dispatch`
   * checks the cache again right before the call.
   */
  private advance(state: FileState, fromQueue?: SlotWait): boolean {
    const next = state.pending;
    if (next === undefined || state.active !== undefined || !state.open) {
      return false;
    }
    // Card 17: while the file has pending previews, its work waits with no timer and no queue
    // place; `releaseFromLabeling` brings it back here.
    if (this.held.has(state.key)) {
      this.cancelWakeup(state);
      this.dequeue(state);
      return false;
    }
    if (this.isDue(state)) {
      state.pending = undefined;
      this.cancelWakeup(state);
      return this.dispatch(state, next, fromQueue);
    }
    // A newer change moved the deadline: no longer due, so it gives up its place (rule 11).
    this.dequeue(state);
    if (this.isQuiet(state) && this.decide(state, next, fromQueue).hit) {
      state.pending = undefined;
      this.cancelWakeup(state);
      return false;
    }
    this.ensureWakeup(state, next);
    return false;
  }

  private cancelWakeup(state: FileState): void {
    if (state.wakeup !== undefined) {
      this.clock.clearTimeout(state.wakeup.handle);
      state.wakeup = undefined;
    }
  }

  /**
   * The file's deadline has come. Nothing seen when the timer was set is trusted: the work may
   * have been replaced, cleared or closed since, or a request may now be running.
   */
  private wake(state: FileState, token: number): void {
    if (
      this.disposed ||
      this.states.get(state.key) !== state ||
      state.wakeup?.token !== token
    ) {
      return;
    }
    state.wakeup = undefined;
    const next = state.pending;
    if (!state.open || next === undefined) {
      return;
    }
    // The running request settles first, and its settlement moves `next` on.
    if (state.active !== undefined) {
      return;
    }
    this.advance(state);
  }

  /**
   * Same content and detector version as the file's latest report, which is what saves, Auto
   * Save and tab switches mostly are. The cache is not consulted: after a failed or unstored
   * analysis a lookup would miss and retry it with nothing new to analyse (card 05).
   */
  private repeat(state: FileState, item: PendingSnapshot): void {
    if (state.active !== undefined || state.pending !== undefined) {
      // The latest report is the running or the pending content, so `hold` only logs it.
      this.hold(state, state.active, item);
      return;
    }
    this.counts.duplicates++;
    this.line(`unchanged ${this.suffix(item)}`);
  }

  /**
   * Work that can't start yet: a request is running for this file, or its quiet period or
   * cooldown hasn't passed. Never starts or aborts a request. Content compares by hash, so
   * `open` + `activate`, unchanged saves and an edit followed by its undo are all duplicates.
   * The running request or the pending snapshot covers a snapshot only under its own detector
   * version: after a version change the same content is new work (card 11, rule 3), so a queued
   * file's replacement is re-checked against its quiet period and the slot queue.
   */
  private hold(
    state: FileState,
    active: ActiveRequest | undefined,
    item: PendingSnapshot,
  ): void {
    if (
      active !== undefined &&
      item.contentHash === active.contentHash &&
      item.detectorVersion === active.detectorVersion &&
      !this.dependenciesMoved(state, active)
    ) {
      if (state.pending === undefined) {
        this.counts.duplicates++;
        this.line(`duplicate of running ${this.suffix(item)}`);
      } else {
        // Back to the running content, which the active request already covers.
        state.pending = undefined;
        this.dequeue(state);
        this.cancelWakeup(state);
        this.counts.pendingCleared++;
        this.line(`pending cleared ${this.suffix(item)}`);
      }
      return;
    }
    if (
      item.contentHash === state.pending?.contentHash &&
      item.detectorVersion === state.pending.detectorVersion
    ) {
      this.counts.duplicates++;
      this.line(`duplicate of pending ${this.suffix(item)}`);
      return;
    }
    if (state.pending === undefined) {
      this.counts.pendingHeld++;
      this.line(`pending ${this.suffix(item)}`);
    } else {
      this.counts.pendingReplaced++;
      this.line(`pending replaced ${this.suffix(item)}`);
    }
    state.pending = item;
    if (active === undefined) {
      this.advance(state);
    } else if (this.isDue(state)) {
      // The running request's settlement starts this work.
      this.cancelWakeup(state);
    } else {
      this.ensureWakeup(state, item);
    }
  }

  /**
   * Card 22 (FR-008): the running request carried a selection, and the selection for the same
   * content now has another fingerprint, so a file it imports changed under it. Its content is
   * then new work, not a duplicate. Single-file runs and a selection that is gone (another
   * scope, or the index behind) compare by content alone, as before.
   */
  private dependenciesMoved(state: FileState, active: ActiveRequest): boolean {
    const running = active.dependencies?.fingerprint;
    if (running === undefined || this.selectContext === undefined) {
      return false;
    }
    const now = this.selectContext(
      {
        workspaceId: state.workspaceId,
        fileUri: state.fileUri,
        contentHash: active.contentHash,
      },
      'protect',
    );
    return now !== undefined && now.fingerprint !== running;
  }

  /**
   * The cache decision. Card 21: under one-hop scope the selection made here, and its
   * fingerprint, are the key for this lookup and for the call this decision may start.
   */
  private decide(
    state: FileState,
    item: PendingSnapshot,
    fromQueue?: SlotWait,
  ): {
    readonly hit: boolean;
    readonly selection?: ContextSelection;
    readonly key: string;
    readonly contextRequested: boolean;
  } {
    const subject = {
      workspaceId: item.snapshot.workspaceId,
      fileUri: item.snapshot.fileUri,
      contentHash: item.contentHash,
    };
    const selection = this.selectContext?.(subject, 'decision');
    const contextRequested =
      this.contextStatus === undefined
        ? selection !== undefined
        : this.contextStatus(subject) !== 'off';
    const key = selection?.fingerprint ?? item.contentHash;
    // Card 22: what a later dependency change is compared with; this decision is the fresh look.
    state.lastKey = key;
    state.freshLook = undefined;
    // Looked up again because another window may have stored it meanwhile, but a miss that
    // queued this same work was already counted.
    const recheck =
      fromQueue !== undefined &&
      fromQueue.missedHash === key &&
      fromQueue.missedVersion === this.detector.version;
    return {
      hit: this.lookup(state, item, recheck, selection, contextRequested),
      selection,
      key,
      contextRequested,
    };
  }

  /** Looks the content up and logs the outcome; true on a hit. */
  private lookup(
    state: FileState,
    item: PendingSnapshot,
    recheck = false,
    selection?: ContextSelection,
    contextRequested = selection !== undefined,
  ): boolean {
    const lookup = this.cache.lookup(
      this.identityOf(item, this.detector.version, selection?.fingerprint),
      { recheck },
    );
    if (lookup.hit) {
      if (item.dependencyChange === true) {
        this.dependencyCounts.cacheHits++;
      }
      const findings = lookup.entry.output.findings.length;
      state.lastOutcome = {
        source: 'cache',
        ok: true,
        findings,
        version: item.snapshot.version,
        contentHash: item.contentHash,
        detectorVersion: this.detector.version,
        at: this.clock.now(),
      };
      this.line(
        `cache hit ${findings} findings ${this.suffix(item, this.detector.version, selection)}`,
      );
      this.deliver(
        item,
        this.detector.version,
        lookup.entry.output.findings,
        'cache',
        modeOfResult({
          selected: selection !== undefined,
          summarised: lookup.entry.summarised,
          requested: contextRequested,
        }),
        selection?.fingerprint,
      );
      const subject = this.subjectOf(state, item);
      const wait = this.waitSplit(state);
      this.observe((o) => o.cacheHit?.(subject, wait, findings));
      return true;
    }
    this.line(
      `cache miss (${describeMiss(lookup)}) ${this.suffix(item, this.detector.version, selection)}`,
    );
    return false;
  }

  /**
   * Only for a file with no active request: the cache decides whether a request starts, then
   * the global limit whether it starts now (rule 11). Only queued work may take a slot while
   * others wait, so a freed slot always goes to the file that has waited longest.
   */
  private dispatch(
    state: FileState,
    item: PendingSnapshot,
    fromQueue?: SlotWait,
  ): boolean {
    // Due now. Work coming back from the slot queue already reported this when it first was.
    if (fromQueue === undefined) {
      const subject = this.subjectOf(state, item);
      const wait = this.waitSplit(state);
      this.observe((o) => o.due?.(subject, wait));
    }
    const decision = this.decide(state, item, fromQueue);
    if (decision.hit) {
      this.dequeue(state);
      return false;
    }
    // Card 21: before the index's first scan ends, a one-hop miss waits for it (constitution XI).
    if (this.indexWait?.waiting() === true) {
      this.enqueue(state, item, undefined, decision.key, true);
      return false;
    }
    const refusal = this.hasSlot() ? this.refusal() : undefined;
    if (
      !this.hasSlot() ||
      refusal !== undefined ||
      (fromQueue === undefined && this.slotQueue.length > 0)
    ) {
      this.enqueue(state, item, refusal, decision.key);
      return false;
    }
    this.start(state, item, decision.contextRequested, decision.selection);
    return true;
  }

  private hasSlot(): boolean {
    return this.maxConcurrent === 0 || this.runningCount < this.maxConcurrent;
  }

  /** Card 15: why the admission check refuses a call now, if it does. */
  private refusal(): string | undefined {
    return this.admission?.refusal();
  }

  /** What queued work waits for: a free slot, or (card 15) the admission check. */
  private queueReason(): 'slot' | 'live' {
    return this.hasSlot() && this.refusal() !== undefined ? 'live' : 'slot';
  }

  /**
   * Keeps the work pending with no timer; a still-due replacement keeps its place. `refusal` is
   * set when a slot was free but the admission check refused the call (card 15).
   */
  private enqueue(
    state: FileState,
    item: PendingSnapshot,
    refusal?: string,
    key = item.contentHash,
    forIndex = false,
  ): void {
    state.pending = item;
    this.cancelWakeup(state);
    const missed = {
      missedHash: key,
      missedVersion: this.detector.version,
    };
    if (state.slotWait !== undefined) {
      Object.assign(state.slotWait, missed);
      return;
    }
    state.slotWait = { followUp: false, ...missed };
    if (item.dependencyChange === true) {
      this.dependencyCounts.held++;
    }
    const subject = this.subjectOf(state, item);
    this.observe((o) => o.slotWait?.(subject));
    this.slotQueue.push(state);
    if (forIndex) {
      this.line(`waiting for index ${this.suffix(item)}`);
      return;
    }
    if (refusal !== undefined) {
      this.counts.liveWaits++;
      this.line(`waiting for live (${refusal}) ${this.suffix(item)}`);
      return;
    }
    this.counts.slotWaits++;
    this.line(
      `waiting for slot (${this.runningCount} running) ${this.suffix(item)}`,
    );
  }

  private dequeue(state: FileState): void {
    if (state.slotWait === undefined) {
      return;
    }
    state.slotWait = undefined;
    this.slotQueue = this.slotQueue.filter((queued) => queued !== state);
  }

  /**
   * Gives freed slots to queued files in order; each is re-checked before its call. Stops at the
   * first refused admission (card 15), so the order holds until it admits again.
   */
  private drain(): void {
    while (
      this.hasSlot() &&
      this.slotQueue.length > 0 &&
      this.refusal() === undefined &&
      this.indexWait?.waiting() !== true
    ) {
      const [state, ...rest] = this.slotQueue;
      this.slotQueue = rest;
      const wait = state.slotWait;
      state.slotWait = undefined;
      if (
        wait !== undefined &&
        this.states.get(state.key) === state &&
        this.advance(state, wait) &&
        wait.followUp
      ) {
        this.counts.followUps++;
      }
    }
  }

  private start(
    state: FileState,
    item: PendingSnapshot,
    contextRequested: boolean,
    dependencies?: ContextSelection,
  ): void {
    const { snapshot, contentHash } = item;
    const active: ActiveRequest = {
      n: ++this.requests,
      snapshot,
      contentHash,
      detectorVersion: this.detector.version,
      controller: new AbortController(),
      contextRequested,
      ...(item.liveRetry === true && { liveRetry: true }),
      ...(dependencies !== undefined && { dependencies }),
      ...(item.dependencyRetry === true && { dependencyRetry: true as const }),
      ...(item.dependencyChange === true && {
        dependencyTriggered: true as const,
      }),
    };
    state.active = active;
    this.runningCount++;
    this.counts.started++;
    this.line(
      `${this.detector.id} start #${active.n} v${snapshot.version} ${snapshot.fileUri}`,
    );
    const subject = this.subjectOf(state, active);
    this.observe((o) => o.started?.(subject, active.n));

    let call: Promise<DetectorResult>;
    try {
      // Called synchronously, so the request has started by the time `submit` returns.
      call = this.detector.analyse(
        {
          workspaceId: snapshot.workspaceId,
          fileUri: snapshot.fileUri,
          languageId: snapshot.languageId,
          version: snapshot.version,
          contentHash,
          content: snapshot.content,
          ...(dependencies !== undefined && { dependencies }),
        },
        active.controller.signal,
        // Card 23 (constitution XIV): only a one-hop job is guarded; single-file runs are as before.
        dependencies === undefined
          ? undefined
          : { current: () => this.inputsCurrent(state, active) },
      );
    } catch (error) {
      call = Promise.reject(error);
    }
    // The contract says detectors never reject; a rejection is a defect, reported as a failure.
    const settled = call.catch(
      (error: unknown): DetectorResult => ({
        ok: false,
        failure: { kind: 'failed', message: messageOf(error) },
      }),
    );
    void this.settle(state, active, settled);
  }

  /**
   * Card 15: when the live-call gate stopped this request, its content is still the file's
   * latest and nothing newer waits, the content is kept rather than dropped. A `live-disabled`
   * skip sent nothing, so it simply waits again. A run the gate interrupted (`gateClosed`) gets
   * one retry when the gate reopens; if that retry is interrupted too, it waits for a new edit or
   * an explicit Enable or Retry. Never retries an ordinary failure.
   */
  private keepIfLiveClosed(
    state: FileState,
    active: ActiveRequest,
    result: DetectorResult,
  ): void {
    // Only an admission check can wake kept work when the gate reopens; without one, keeping it
    // would just run it again at once.
    if (
      this.admission === undefined ||
      result.ok ||
      !state.open ||
      state.pending !== undefined ||
      active.contentHash !== state.latestHash ||
      active.detectorVersion !== this.detector.version
    ) {
      return;
    }
    const item: PendingSnapshot = {
      snapshot: active.snapshot,
      contentHash: active.contentHash,
      detectorVersion: active.detectorVersion,
    };
    const { failure } = result;
    if (failure.kind === 'skipped') {
      if (failure.reason === 'live-disabled') {
        state.pending =
          active.liveRetry === true ? { ...item, liveRetry: true } : item;
        this.line(`pending kept (live closed) ${this.suffix(item)}`);
      }
      return;
    }
    if (failure.gateClosed !== true) {
      return;
    }
    if (active.liveRetry === true) {
      state.interrupted = item;
      this.line(
        `interrupted again; waiting for an edit or Retry ${this.suffix(item)}`,
      );
      return;
    }
    state.pending = { ...item, liveRetry: true };
    this.line(`pending kept for one retry (live closed) ${this.suffix(item)}`);
  }

  /**
   * Card 17: hands a result to the suggestion store; its failure never affects scheduling. Card
   * 23: a `fingerprint` marks a result with context and is what the store compares at each read.
   */
  private deliver(
    item: PendingSnapshot,
    detectorVersion: string,
    findings: readonly DetectorFinding[],
    source: DeliveredResult['source'],
    mode: AnalysisMode,
    fingerprint?: string,
    unreadable = 0,
  ): void {
    if (this.onDelivery === undefined) {
      return;
    }
    try {
      this.onDelivery({
        workspaceId: item.snapshot.workspaceId,
        fileUri: item.snapshot.fileUri,
        contentHash: item.contentHash,
        content: item.snapshot.content,
        detectorId: this.detector.id,
        detectorVersion,
        findings,
        source,
        ...(fingerprint !== undefined && {
          withContext: true as const,
          fingerprint,
        }),
        ...(unreadable > 0 && { unreadableDependencies: unreadable }),
        mode,
      });
    } catch (error) {
      this.line(`delivery listener error: ${messageOf(error)}`);
    }
  }

  /** A throwing listener must not leave the file's pending work stranded. */
  private report(event: SettledRequest): void {
    if (this.onSettled === undefined) {
      return;
    }
    try {
      this.onSettled(event);
    } catch (error) {
      this.line(`settle listener error: ${messageOf(error)}`);
    }
  }

  /** A settlement only acts while its request is still the file's active one. */
  /**
   * Card 21 (constitution III, clarification Q5): what a settled result with context does. With
   * no context, or a mock result that reports none, it is stored under the decision's key.
   * - A dependency couldn't be read: delivered, with the count for its hint; not stored (no key).
   * - A dependency changed under the run: stored under the fingerprint of the text actually read.
   *   On the first run it is stale: not delivered, and the content is queued once more. On that
   *   retry it is delivered, so a dependency that keeps changing can't loop.
   */
  private settlementOf(
    active: ActiveRequest,
    result: DetectorResult,
  ): {
    readonly key: string | undefined;
    readonly deliver: boolean;
    readonly requeue: boolean;
    readonly unreadable: number;
  } {
    const selection = active.dependencies;
    const decided = selection?.fingerprint ?? active.contentHash;
    const context = result.ok ? result.output.context : undefined;
    if (selection === undefined || context === undefined) {
      return { key: decided, deliver: true, requeue: false, unreadable: 0 };
    }
    if (context.unreadable > 0) {
      return {
        key: undefined,
        deliver: true,
        requeue: false,
        unreadable: context.unreadable,
      };
    }
    if (context.changed === 0) {
      return { key: decided, deliver: true, requeue: false, unreadable: 0 };
    }
    const read = analysisFingerprint(
      active.contentHash,
      {
        candidates: context.read.flatMap((r) =>
          r.contentHash === null
            ? []
            : [{ uri: r.uri, contentHash: r.contentHash }],
        ),
        omitted: selection.omitted,
        indexIncomplete: selection.indexIncomplete,
      },
      CONTEXT_VERSION,
    );
    const retry = active.dependencyRetry === true;
    return { key: read, deliver: retry, requeue: !retry, unreadable: 0 };
  }

  private isCurrent(state: FileState, active: ActiveRequest): boolean {
    return (
      !this.disposed &&
      this.states.get(state.key) === state &&
      state.active === active
    );
  }

  /**
   * Card 23: the guard's answer. The request is still the open file's active one, for its latest
   * content and the detector version now, and the selection for that content has the run's
   * fingerprint. Reads state only.
   */
  private inputsCurrent(state: FileState, active: ActiveRequest): boolean {
    return (
      this.isCurrent(state, active) &&
      state.open &&
      state.latestHash === active.contentHash &&
      this.detector.version === active.detectorVersion &&
      !this.dependenciesMoved(state, active) &&
      !this.selectionGone(state, active)
    );
  }

  /**
   * Card 25 (constitution XIV): the run carried a selection and the same content now gives none:
   * the scope switched to current file only, or every selected import stopped resolving. Sending
   * the old selection would pay for an analysis no longer asked for. A selection missing only
   * because the index is behind for this content isn't gone: that case stays MFTC-23's.
   * `dependenciesMoved` keeps comparing by content alone here, for card 22's tab switches.
   */
  private selectionGone(state: FileState, active: ActiveRequest): boolean {
    if (active.dependencies === undefined || this.selectContext === undefined) {
      return false;
    }
    const subject = {
      workspaceId: state.workspaceId,
      fileUri: state.fileUri,
      contentHash: active.contentHash,
    };
    return (
      this.selectContext(subject, 'protect') === undefined &&
      this.contextStatus?.(subject) !== 'index-behind'
    );
  }

  /**
   * Card 23: a one-hop run skipped because its inputs moved before its first request. If the
   * selection moved and nothing else is pending (the change was capped, say), the latest content
   * is decided again. If only the text read differs, the index hasn't caught up yet: its report
   * will schedule the file (card 22), so requeueing now would only read the same old selection
   * again.
   */
  private requeueInputsChanged(state: FileState, active: ActiveRequest): void {
    const snapshot = state.latestSnapshot;
    if (
      !state.open ||
      state.pending !== undefined ||
      snapshot === undefined ||
      state.latestDetectorVersion !== this.detector.version
    ) {
      return;
    }
    const item: PendingSnapshot = {
      snapshot,
      contentHash: state.latestHash,
      detectorVersion: state.latestDetectorVersion,
      ...(active.dependencyTriggered === true && {
        dependencyChange: true as const,
      }),
    };
    const gone =
      state.latestHash === active.contentHash &&
      this.selectionGone(state, active);
    if (
      state.latestHash === active.contentHash &&
      !this.dependenciesMoved(state, active) &&
      !gone
    ) {
      this.line(`inputs changed; left for the index ${this.suffix(item)}`);
      return;
    }
    state.pending = item;
    if (item.dependencyChange === true) {
      this.dependencyCounts.queued++;
    }
    // Card 25: the cause, so the log tells a selection that went from one that moved.
    this.line(
      `pending (${gone ? 'selection gone' : 'inputs changed'}) ${this.suffix(item)}`,
    );
  }

  private async settle(
    state: FileState,
    active: ActiveRequest,
    call: Promise<DetectorResult>,
  ): Promise<void> {
    const result = await call;
    // Before the current check: a skip made no call whether or not its result is still wanted.
    const skippedFor = skipReasonOf(result);
    if (skippedFor !== undefined) {
      this.counts.skipped++;
    }
    // Card 23: likewise, a call for dependency-triggered work happened whether or not it's wanted.
    if (active.dependencyTriggered === true) {
      if (skippedFor === undefined) {
        this.dependencyCounts.calls++;
      } else if (skippedFor === 'inputs-changed') {
        this.dependencyCounts.rechecked++;
      }
    }
    if (!this.isCurrent(state, active)) {
      return;
    }
    const { snapshot } = active;
    this.line(
      `${this.detector.id} ${describeOutcome(result)} #${active.n} v${snapshot.version} ${snapshot.fileUri}`,
    );

    let stored = false;
    let eligible = false;
    const plan = this.settlementOf(active, result);
    if (result.ok && plan.key === undefined) {
      // Card 21 (constitution III): a dependency couldn't be read, so the context was incomplete
      // for a passing reason. Shown, with a note in its hint, but never stored.
      this.line(
        `not stored (dependency unreadable) ${this.suffix(active, active.detectorVersion, active.dependencies)}`,
      );
      eligible =
        active.contentHash === state.latestHash &&
        active.detectorVersion === this.detector.version &&
        state.open;
      this.line(
        `result ${eligible ? 'current' : 'stale'} #${active.n} v${snapshot.version} ${snapshot.fileUri}`,
      );
    } else if (result.ok && plan.key !== undefined) {
      // Stored under the content actually analysed, and before release, so the next lookup
      // for this file already sees it. A stale result is still correct for its own content,
      // but must never evict the result for the file's current or pending content (card 16A).
      // Card 21: "the content" is the analysis fingerprint, which for a dependency that changed
      // under the run is that of the text actually read.
      const outcome = await this.cache.store(
        this.identityOf(active, active.detectorVersion, plan.key),
        result,
        { protect: this.protectedKeys(state) },
      );
      if (!this.isCurrent(state, active)) {
        return;
      }
      stored = outcome.status === 'stored';
      if (outcome.status === 'stored') {
        this.line(
          `cache stored ${result.output.findings.length} findings ${this.suffix(active, active.detectorVersion, active.dependencies, plan.key)}`,
        );
        // Card 16A: a full scope made room by dropping its least recently used content.
        if (outcome.evicted !== undefined) {
          this.line(
            `cache evicted sha ${outcome.evicted.slice(0, 8)} ${this.detector.id}@${active.detectorVersion} ${snapshot.fileUri}`,
          );
        }
      } else if (outcome.status === 'failed') {
        this.line(
          `cache store failed: ${outcome.message} ${this.suffix(active, active.detectorVersion)}`,
        );
      } else if (outcome.reason === 'protected') {
        // Defensive: at most 2 protected hashes can't fill a scope of CACHE_CAPACITY (4).
        this.line(
          `cache not retained (protected) ${this.suffix(active, active.detectorVersion)}`,
        );
      }
      // Decided after the store, so snapshots that arrived while storing count too. Caching and
      // showing are separate: only a current result may ever be shown (stale-result guard).
      // Card 21: a dependency that changed under the run makes the result stale for A too.
      eligible =
        active.contentHash === state.latestHash &&
        active.detectorVersion === this.detector.version &&
        state.open &&
        plan.deliver;
      this.line(
        plan.requeue
          ? `result stale (dependency changed) #${active.n} v${snapshot.version} ${snapshot.fileUri}`
          : `result ${eligible ? 'current' : 'stale'} #${active.n} v${snapshot.version} ${snapshot.fileUri}`,
      );
    }

    // Card 22: the key the result is filed under is what a later dependency change compares with.
    if (result.ok && plan.key !== undefined) {
      state.lastKey = plan.key;
    }
    state.active = undefined;
    this.runningCount--;
    const at = this.clock.now();
    const skipped = skippedFor;
    // A skip made no call, so it starts no cooldown and leaves an earlier one as it was.
    if (skipped === undefined) {
      state.lastSettledAt = at;
    }
    state.lastOutcome = {
      source: 'detector',
      ok: result.ok,
      ...(result.ok && { findings: result.output.findings.length }),
      ...(skipped !== undefined && { skipped }),
      version: snapshot.version,
      contentHash: active.contentHash,
      detectorVersion: active.detectorVersion,
      at,
    };
    this.report({
      workspaceId: snapshot.workspaceId,
      fileUri: snapshot.fileUri,
      version: snapshot.version,
      n: active.n,
      contentHash: active.contentHash,
      detectorId: this.detector.id,
      detectorVersion: active.detectorVersion,
      result,
      stored,
      eligible,
    });
    if (result.ok && plan.deliver) {
      this.deliver(
        active,
        active.detectorVersion,
        result.output.findings,
        'detector',
        modeOfResult({
          selected: active.dependencies !== undefined,
          summarised: result.output.context?.summarised.length,
          requested: active.contextRequested,
        }),
        active.dependencies === undefined
          ? undefined
          : (plan.key ?? active.dependencies.fingerprint),
        plan.unreadable,
      );
    }
    const subject = this.subjectOf(state, active);
    this.observe((o) => o.settled?.(subject, active.n, result));

    this.keepIfLiveClosed(state, active, result);
    if (skipped === 'inputs-changed') {
      this.requeueInputsChanged(state, active);
    }
    // Card 21: content whose dependency changed under its run is decided once more, through the
    // cache after the cooldown, like any follow-up. A newer edit takes its place instead.
    if (
      plan.requeue &&
      state.open &&
      state.pending === undefined &&
      active.contentHash === state.latestHash &&
      active.detectorVersion === this.detector.version
    ) {
      state.pending = {
        snapshot: active.snapshot,
        contentHash: active.contentHash,
        detectorVersion: active.detectorVersion,
        dependencyRetry: true,
      };
    }

    // Only the latest pending snapshot goes on, through the cache; the settled request itself
    // is never retried here, even if it failed. A completion starts a cooldown (a skip doesn't),
    // so work that isn't due keeps waiting, its wake-up moved to its next check if that changed. While other
    // files wait for a slot, due follow-up work joins the back of their queue (rule 11).
    if (state.pending !== undefined) {
      if (this.advance(state)) {
        this.counts.followUps++;
      } else if (state.slotWait !== undefined) {
        state.slotWait.followUp = true;
      }
    } else {
      this.forgetIfClosed(state);
    }
    this.drain();
  }
}
