import {
  ResultCache,
  sha256Hex,
  type CacheStore,
} from '@/background/cache/resultCache';
import {
  BackgroundDetector,
  type DetectorMode,
} from '@/background/detector/backgroundDetector';
import { MockDetector } from '@/background/detector/mockDetector';
import { RealDetector } from '@/background/detector/realDetector';
import { createLoggingSink } from '@/background/events/loggingSink';
import {
  GATE_REASON_TEXT,
  LiveController,
  MAX_LIVE_TYPES,
  modeAdmission,
  RESERVE_PER_ANALYSIS,
  type LiveGateReason,
} from '@/background/live/liveController';
import { QuotaLedger } from '@/background/live/quotaLedger';
import type { QuotaStore } from '@/background/live/quotaStore';
import type { DependencyChange } from '@/background/imports/types';
import type { Clock } from '@/background/scheduler/clock';
import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_QUIET_MS,
  Scheduler,
} from '@/background/scheduler/scheduler';
import { RequestTimeline } from '@/background/scheduler/timeline';
import { buildDependencyContext } from '@/context/dependencyContext/build';
import {
  DEFAULT_CONTEXT_LIMITS,
  type ContextLimits,
} from '@/context/dependencyContext/limits';
import {
  describeSelection,
  selectDependencies,
  type ImportSource,
} from '@/context/dependencyContext/select';
import type { AnalysisScope } from '@/context/dependencyContext/types';
import { extractSummary } from '@/context/javaParser';
import { SuggestionPresenter } from '@/background/suggestions/suggestionPresenter';
import { SuggestionStore } from '@/background/suggestions/suggestionStore';
import { typeKeysFor } from '@/background/suggestions/typeKeys';
import type {
  PendingChange,
  PendingResolution,
} from '@/comment/pendingPreviews';
import type { AdrSummary } from '@/context/findAdrs';
import type { ClaudeClient } from '@/detection/detectTechnicalCredit';

/** Everything the Background Agent needs from outside: the extension binds real ones, tests fakes. */
export interface BackgroundDeps {
  readonly clock: Clock;
  /** The timeline's monotonic clock (`performance.now` in the extension). */
  readonly monotonicNow: () => number;
  readonly log: (line: string) => void;
  /** Where results persist: `globalState` in the extension. */
  readonly cacheStore: CacheStore;
  /** The usage record shared by every window (card 15). */
  readonly quotaStore: QuotaStore;
  readonly windowId: string;
  /** The engineer's per-workspace choice to allow paid calls. */
  readonly liveEnabled: () => boolean;
  readonly trusted: () => boolean;
  readonly credentialPresent: () => boolean;
  /**
   * The Claude client the real detector calls, already bound with the SDK's retries off and
   * provider errors classified. The live controller wraps it here.
   */
  readonly client: ClaudeClient;
  readonly adrsFor: () => readonly AdrSummary[];
  readonly fileNameOf: (fileUri: string) => string;
  readonly mode: DetectorMode;
  readonly mockVersion: string;
  /** The workspace a file URI belongs to, as the file-event monitor reports it. */
  readonly workspaceIdOf: (fileUri: string) => string;
  /**
   * Card 20: one-hop dependency context. Absent (the card 18 end-to-end suite, and any caller
   * that predates card 20), every analysis takes the single-file path.
   */
  readonly context?: {
    /**
     * Card 19's index; card 21 also needs its first-scan signal (constitution XI), and card 22
     * its report of which open files an update may affect.
     */
    readonly index: ImportSource & {
      firstScanEnded(): boolean;
      onFirstScanEnded(listener: () => void): () => void;
      onDependencyChange(
        listener: (change: DependencyChange) => void,
      ): () => void;
    };
    /** An open document's latest text, else the disk's; `undefined` when unreadable. */
    readonly readText: (uri: string) => Promise<string | undefined>;
    /** The analysis scope now, read at every selection. */
    readonly scope: () => AnalysisScope;
    readonly limits?: ContextLimits;
  };
}

export interface BackgroundAssembly {
  readonly cache: ResultCache;
  readonly mock: MockDetector;
  readonly live: LiveController;
  readonly detector: BackgroundDetector;
  readonly suggestions: SuggestionStore;
  readonly scheduler: Scheduler;
  readonly presenter: SuggestionPresenter;
  /** Logs the live gate when real mode is selected or the gate changes; call after a mode switch. */
  readonly logGate: () => void;
  /** Card 17: the labeling UI's events, wired into the scheduler's hold and the store. */
  readonly labeling: {
    pendingChanged(change: PendingChange): void;
    resolved(resolution: PendingResolution): void;
  };
  /**
   * Card 21: call when the analysis scope setting changes, so work waiting for the index's
   * first scan is decided again at once if one-hop scope was switched off.
   */
  readonly contextChanged: () => void;
  /** Disposes what the assembly created. The composition root and the end-to-end suite both call it. */
  dispose(): void;
}

/**
 * Card 18 (BA-18): the Background Agent's object graph, without `vscode`. The composition root
 * (`backgroundAgent.ts`) binds the real clock, storage and Claude client and calls this; the
 * end-to-end suite calls it with fakes, so both run the same wiring. See ARCHITECTURE.md,
 * "Verification (card 18)".
 */
export function assembleBackground(deps: BackgroundDeps): BackgroundAssembly {
  const { clock, log } = deps;
  const cache = new ResultCache({
    store: deps.cacheStore,
    now: () => clock.now(),
  });
  const mock = new MockDetector({ timers: clock, version: deps.mockVersion });
  // Card 15: the live-call gate. Off until the engineer enables it for this workspace.
  const live = new LiveController({
    clock,
    enabled: deps.liveEnabled,
    trusted: deps.trusted,
    credentialPresent: deps.credentialPresent,
    ledger: new QuotaLedger({
      store: deps.quotaStore,
      windowId: deps.windowId,
      clock,
      reservePerAnalysis: RESERVE_PER_ANALYSIS,
    }),
  });
  // Card 14: the same detection core as the manual command. Card 15: every billed request passes
  // the controller, which counts it.
  const stamp = (line: string): string =>
    `${new Date(clock.now()).toISOString()} ${line}`;
  const context = deps.context;
  const limits = context?.limits ?? DEFAULT_CONTEXT_LIMITS;
  const real = new RealDetector({
    client: live.wrap(deps.client),
    adrsFor: deps.adrsFor,
    clock,
    fileNameOf: deps.fileNameOf,
    maxTypes: MAX_LIVE_TYPES,
    // Card 20: summaries are built once per analysis, after the live gate let it run.
    ...(context !== undefined && {
      buildContext: (selection, signal, fileUri) =>
        buildDependencyContext(
          fileUri,
          selection,
          {
            readText: context.readText,
            hash: sha256Hex,
            summarise: extractSummary,
            limits,
            log: (line) => log(stamp(line)),
          },
          signal,
        ),
    }),
  });
  const detector = new BackgroundDetector({
    mock,
    real,
    mode: deps.mode,
    liveCalls: () => {
      const gate = live.gate();
      return gate.open || gate.reason === undefined
        ? { permitted: true }
        : { permitted: false, reason: GATE_REASON_TEXT[gate.reason] };
    },
    liveSession: () => live.begin(),
  });
  let loggedGate: LiveGateReason | 'open' | undefined;
  const logGate = (): void => {
    if (detector.mode !== 'real') {
      loggedGate = undefined;
      return;
    }
    const gate = live.gate();
    const state = gate.reason ?? 'open';
    if (state === loggedGate) {
      return;
    }
    loggedGate = state;
    log(
      stamp(
        gate.reason === undefined
          ? 'live analysis open'
          : `live analysis waiting: ${GATE_REASON_TEXT[gate.reason]}`,
      ),
    );
  };
  logGate();
  const stopGateLog = live.onChange(logGate);
  // Card 15A: one `timing` line per request or cache hit, on the monotonic clock.
  const timeline = new RequestTimeline({
    now: deps.monotonicNow,
    log: (line) => log(stamp(line)),
  });
  // Card 17: the one boundary through which fresh results and cache hits reach the labeling UI.
  // Card 23 (constitution XIV): a result with context shows only while A's fingerprint, worked out
  // from index metadata exactly as the scheduler's selection is, is the one it was computed for.
  const suggestions = new SuggestionStore({
    typeKeys: typeKeysFor,
    ...(context !== undefined && {
      scope: context.scope,
      currentFingerprint: (fileUri: string, contentHash: string) =>
        selectDependencies(
          { fileUri, contentHash },
          context.scope(),
          context.index,
          limits,
        ).selection?.fingerprint ?? contentHash,
    }),
  });
  // Card 21 (constitution XI): under one-hop scope, a cache miss before the index's first scan
  // ends waits for it, with no timer; the scan's end or a scope change lets it go.
  const scopeListeners = new Set<() => void>();
  const indexWait =
    context === undefined
      ? undefined
      : {
          waiting: () =>
            context.scope() === 'oneHopImports' &&
            !context.index.firstScanEnded(),
          onChange: (listener: () => void) => {
            const stopScan = context.index.onFirstScanEnded(listener);
            scopeListeners.add(listener);
            return () => {
              stopScan();
              scopeListeners.delete(listener);
            };
          },
        };
  const scheduler = new Scheduler({
    inner: createLoggingSink(log),
    detector,
    cache,
    hash: sha256Hex,
    log,
    clock,
    quietMs: DEFAULT_QUIET_MS,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    maxConcurrent: DEFAULT_MAX_CONCURRENT,
    observer: timeline,
    admission: modeAdmission({ detector, controller: live }),
    onDelivery: (delivery) => void suggestions.deliver(delivery),
    ...(indexWait !== undefined && { indexWait }),
    // Card 20: decided at every cache decision, from the index's metadata only.
    ...(context !== undefined && {
      selectContext: (snapshot, purpose) => {
        const { selection, report } = selectDependencies(
          snapshot,
          context.scope(),
          context.index,
          limits,
        );
        // A store only asks which identities to protect; that is not a decision to log.
        if (report !== undefined && purpose === 'decision') {
          log(stamp(describeSelection(snapshot.fileUri, report)));
        }
        return selection;
      },
      // Card 25: names a single-file result's mode, and tells the pre-request check a selection
      // that is gone from one the index hasn't caught up with. Metadata only; logs nothing.
      contextStatus: (snapshot) => {
        const { report } = selectDependencies(
          snapshot,
          context.scope(),
          context.index,
          limits,
        );
        if (report === undefined) {
          return 'off';
        }
        return report.indexBehind ? 'index-behind' : 'on';
      },
    }),
  });
  // Card 22 (constitution XIII): the index reports and the scheduler decides, under one-hop
  // scope only; a change under current-file scope schedules nothing. Card 23: under either scope
  // the hints of every file named, capped or waiting ones included, are checked again at once.
  const stopDependencyChanges = context?.index.onDependencyChange((change) => {
    suggestions.dependenciesChanged(change.dependents);
    if (context.scope() === 'oneHopImports') {
      scheduler.dependenciesChanged(change);
    }
  });
  const presenter = new SuggestionPresenter({
    store: suggestions,
    detectorVersion: () => detector.version,
    hash: sha256Hex,
  });
  return {
    cache,
    mock,
    live,
    detector,
    suggestions,
    scheduler,
    presenter,
    logGate,
    contextChanged: () => {
      for (const listener of [...scopeListeners]) {
        listener();
      }
      // Card 23: what a hint is current against changed with the scope.
      suggestions.refresh();
    },
    labeling: {
      // Card 17: while a file has pending previews, their inserted text is not the engineer's
      // code: its analysis waits and its hints hide, and it is analysed once after the last.
      pendingChanged: ({ uri, count }) => {
        const workspaceId = deps.workspaceIdOf(uri);
        if (count > 0) {
          scheduler.holdForLabeling(workspaceId, uri);
        } else {
          scheduler.releaseFromLabeling(workspaceId, uri);
        }
        suggestions.setPendingPreviews(uri, count);
      },
      resolved: ({ id, outcome }) => presenter.resolved(id, outcome),
    },
    dispose: () => {
      stopDependencyChanges?.();
      suggestions.dispose();
      scheduler.dispose();
      stopGateLog();
      live.dispose();
      detector.dispose();
    },
  };
}
