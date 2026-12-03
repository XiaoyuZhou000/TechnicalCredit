import * as path from 'path';
import { performance } from 'perf_hooks';
import * as vscode from 'vscode';

import { assembleBackground } from '@/background/assembly';
import { sha256Hex } from '@/background/cache/resultCache';
import type { ManualDependencies } from '@/analyse';
import type { DetectorMode } from '@/background/detector/backgroundDetector';
import {
  DEFAULT_MOCK_VERSION,
  versionProblem,
} from '@/background/detector/mockDetector';
import { DetectorVersionTracker } from '@/background/detector/versionTracker';
import { fanOutSink } from '@/background/events/fanOutSink';
import { startFileEventMonitor } from '@/background/events/fileEventMonitor';
import { NO_WORKSPACE_ID } from '@/background/events/fileEvents';
import { describeSinkError } from '@/background/events/loggingSink';
import { WorkspaceIndex } from '@/background/imports/workspaceIndex';
import {
  createDiskReader,
  createTextReader,
  startWorkspaceWatcher,
} from '@/background/imports/workspaceWatcher';
import { FileQuotaStore } from '@/background/live/fileQuotaStore';
import type { Clock } from '@/background/scheduler/clock';
import { DEFAULT_MAX_CONCURRENT } from '@/background/scheduler/scheduler';
import { BackgroundStatus } from '@/background/status/backgroundStatus';
import { BackgroundStatusPanel } from '@/background/status/statusPanel';
import type { PendingAnnotation } from '@/comment/pendingAnnotation';
import {
  registerPreviewSuggestionCommand,
  SuggestionLens,
} from '@/comment/suggestionLens';
import { DEFAULT_CONTEXT_LIMITS } from '@/context/dependencyContext/limits';
import { manualDependencyContext } from '@/context/dependencyContext/manual';
import type {
  AnalysisScope,
  MftcApplicability,
} from '@/context/dependencyContext/types';
import { findAdrs, type AdrSummary } from '@/context/findAdrs';
import { extractOutline, extractSummary } from '@/context/javaParser';
import {
  callClaude,
  credentialPresent,
  reloadCredential,
} from '@/utils/claude';
import { classifyClaudeError } from '@/utils/claudeErrors';

/** The one place real time is bound; core modules only ever see a `Clock`. */
const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  // Handles only ever come from `setTimeout` above, so the narrowing is safe.
  clearTimeout: (handle) =>
    clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
};

const SETTINGS_SECTION = 'technicalcredit.background';
const MOCK_VERSION_SETTING = 'mockDetectorVersion';
const DETECTOR_SETTING = 'detector';
const DEFAULT_MODE: DetectorMode = 'mock';
/** Card 20's profile switches; application-scoped, so a repository can't set them (FR-003). */
const SCOPE_SETTING = 'analysisScope';
const APPLICABILITY_SETTING = 'mftcApplicability';
const DEFAULT_SCOPE: AnalysisScope = 'currentFile';
const DEFAULT_APPLICABILITY: MftcApplicability = 'backgroundOnly';

/** One of `allowed`, or the default with why the setting's value can't be used. */
function readChoice<T extends string>(
  setting: string,
  allowed: readonly T[],
  fallback: T,
): { readonly value: T; readonly reason?: string } {
  const value = vscode.workspace
    .getConfiguration(SETTINGS_SECTION)
    .get<unknown>(setting);
  if (value === undefined) {
    return { value: fallback };
  }
  const match = allowed.find((choice) => choice === value);
  return match !== undefined
    ? { value: match }
    : {
        value: fallback,
        reason:
          typeof value === 'string'
            ? `${JSON.stringify(value)} is not one of ${allowed.join(', ')}`
            : `not a string (${typeof value})`,
      };
}

/** Card 20: read at every selection, so a change applies from the next analysis (FR-004). */
function readAnalysisScope(): AnalysisScope {
  return readChoice<AnalysisScope>(
    SCOPE_SETTING,
    ['currentFile', 'oneHopImports'],
    DEFAULT_SCOPE,
  ).value;
}

function readApplicability(): MftcApplicability {
  return readChoice<MftcApplicability>(
    APPLICABILITY_SETTING,
    ['backgroundOnly', 'backgroundAndManual'],
    DEFAULT_APPLICABILITY,
  ).value;
}

/** Logs an unusable profile setting once, at startup or when it changes. */
function reportProfileSettings(log: (line: string) => void): void {
  const scope = readChoice<AnalysisScope>(
    SCOPE_SETTING,
    ['currentFile', 'oneHopImports'],
    DEFAULT_SCOPE,
  );
  if (scope.reason !== undefined) {
    settingIgnored(
      log,
      'analysis scope',
      `${scope.reason}; using ${DEFAULT_SCOPE}`,
    );
  }
  const applicability = readChoice<MftcApplicability>(
    APPLICABILITY_SETTING,
    ['backgroundOnly', 'backgroundAndManual'],
    DEFAULT_APPLICABILITY,
  );
  if (applicability.reason !== undefined) {
    settingIgnored(
      log,
      'MFTC applicability',
      `${applicability.reason}; using ${DEFAULT_APPLICABILITY}`,
    );
  }
}

/**
 * Card 15: the engineer's per-workspace choice to allow paid background calls. Kept in the
 * extension's own `workspaceState`, never in settings, so a repository can't switch it on.
 */
const LIVE_ENABLED_KEY = 'technicalCredit.liveAnalysis.enabled';

/** The mock's version from settings (card 11), or why the value can't be used. */
function readMockVersion():
  | { readonly version: string }
  | { readonly reason: string } {
  const value = vscode.workspace
    .getConfiguration(SETTINGS_SECTION)
    .get<unknown>(MOCK_VERSION_SETTING);
  if (typeof value !== 'string') {
    return { reason: `not a string (${typeof value})` };
  }
  const problem = versionProblem(value);
  return problem === undefined ? { version: value } : { reason: problem };
}

/** The background detector mode from settings (card 14), or why the value can't be used. */
function readDetectorMode():
  | { readonly mode: DetectorMode }
  | { readonly reason: string } {
  const value = vscode.workspace
    .getConfiguration(SETTINGS_SECTION)
    .get<unknown>(DETECTOR_SETTING);
  // Unset reads as undefined when the host hasn't registered the contributed default (seen in
  // an Extension Development Host started before the setting existed); that is the default.
  if (value === undefined) {
    return { mode: DEFAULT_MODE };
  }
  return value === 'mock' || value === 'real'
    ? { mode: value }
    : {
        reason: `${JSON.stringify(value)} is not "mock" or "real"`,
      };
}

/**
 * The ADRs the manual command reads: those of the first workspace folder, whichever folder the
 * file is in, so both find the same matches. `findAdrs` reads the disk synchronously on the
 * extension host, so the answer is kept until something under a `docs` folder changes or the
 * first folder does.
 */
function createAdrReader(): vscode.Disposable & {
  readonly read: () => readonly AdrSummary[];
} {
  let cached:
    | { readonly root: string; readonly adrs: readonly AdrSummary[] }
    | undefined;
  const watcher = vscode.workspace.createFileSystemWatcher(
    '{**/docs,**/docs/**}',
  );
  const forget = (): void => {
    cached = undefined;
  };
  watcher.onDidCreate(forget);
  watcher.onDidChange(forget);
  watcher.onDidDelete(forget);
  return {
    read: () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
      if (cached?.root !== root) {
        cached = { root, adrs: root === '' ? [] : findAdrs(root) };
      }
      return cached.adrs;
    },
    dispose: () => watcher.dispose(),
  };
}

function settingIgnored(
  log: (line: string) => void,
  setting: string,
  reason: string,
): void {
  log(
    `${new Date(realClock.now()).toISOString()} ${setting} setting ignored: ${reason}`,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What the Background Agent offers the rest of the extension. */
export interface BackgroundAgent {
  /** Card 20: the manual command's one-hop context, from the same index and limits. */
  readonly dependenciesFor: ManualDependencies;
}

/** Composition root for the Background Agent; every piece it creates is disposed with the extension. */
export interface BackgroundAgentOptions {
  /** Card 17: the labeling UI's controller, shared with the manual command. */
  readonly annotations: PendingAnnotation;
}

export function startBackgroundAgent(
  context: vscode.ExtensionContext,
  options: BackgroundAgentOptions,
): BackgroundAgent {
  // Card 17: suggestions preview through the same controller as the manual command.
  const { annotations } = options;
  const channel = vscode.window.createOutputChannel(
    'Technical Credit (Background)',
  );
  const log = (line: string): void => channel.appendLine(line);
  const configured = readMockVersion();
  if ('reason' in configured) {
    settingIgnored(
      log,
      'detector version',
      `${configured.reason}; using ${DEFAULT_MOCK_VERSION}`,
    );
  }
  const configuredMode = readDetectorMode();
  if ('reason' in configuredMode) {
    settingIgnored(
      log,
      'detector mode',
      `${configuredMode.reason}; using ${DEFAULT_MODE}`,
    );
  }
  const adrs = createAdrReader();
  reportProfileSettings(log);
  const readText = createTextReader();
  // Card 19: the workspace import index discovers and never analyses. Card 20 reads it when it
  // selects one-hop context, so it exists before the scheduler; the monitor, created below,
  // still feeds the scheduler first.
  const importIndex = new WorkspaceIndex({
    reader: createDiskReader(),
    outline: extractOutline,
    hash: sha256Hex,
    now: () => realClock.now(),
    log,
  });
  // Card 18: the object graph is vscode-free and shared with the end-to-end suite; only the real
  // bindings are made here.
  const background = assembleBackground({
    clock: realClock,
    monotonicNow: () => performance.now(),
    log,
    // `globalState` persists across restarts; no `setKeysForSync`, so results stay on this machine.
    cacheStore: context.globalState,
    // One locked file in the extension's global storage, which every window of this user on this
    // machine shares, so admission is atomic across windows and survives restarts.
    quotaStore: new FileQuotaStore({
      file: path.join(context.globalStorageUri.fsPath, 'live-quota.json'),
      clock: realClock,
    }),
    windowId: vscode.env.sessionId,
    liveEnabled: () =>
      context.workspaceState.get<unknown>(LIVE_ENABLED_KEY) === true,
    trusted: () => vscode.workspace.isTrusted,
    credentialPresent,
    // Card 15: no SDK retries, so every billed request passes the controller, which counts it and
    // reacts to provider errors classified outside the core.
    client: (systemPrompt, userMessage, signal) =>
      callClaude(systemPrompt, userMessage, signal, undefined, {
        maxRetries: 0,
      }).catch((error: unknown) => {
        throw classifyClaudeError(error) ?? error;
      }),
    adrsFor: () => adrs.read(),
    fileNameOf: (fileUri) => vscode.Uri.parse(fileUri).fsPath,
    mode: 'mode' in configuredMode ? configuredMode.mode : DEFAULT_MODE,
    mockVersion:
      'version' in configured ? configured.version : DEFAULT_MOCK_VERSION,
    workspaceIdOf: (fileUri) =>
      vscode.workspace
        .getWorkspaceFolder(vscode.Uri.parse(fileUri))
        ?.uri.toString() ?? NO_WORKSPACE_ID,
    // Card 20: one-hop dependency context, off unless the user selects it.
    context: {
      index: importIndex,
      readText,
      scope: readAnalysisScope,
    },
  });
  const {
    cache,
    mock,
    live,
    detector,
    suggestions,
    scheduler,
    presenter,
    logGate,
    labeling,
  } = background;
  // Card 17: passive hints, and their click, through the manual command's labeling controller.
  const suggestionLens = new SuggestionLens({
    store: suggestions,
    detectorVersion: () => detector.version,
    hash: sha256Hex,
  });
  const lensRegistration = vscode.languages.registerCodeLensProvider(
    { language: 'java' },
    suggestionLens,
  );
  const previewSuggestion = registerPreviewSuggestionCommand(
    presenter,
    annotations,
    suggestionLens,
  );
  // A version switch makes every result stale until new ones arrive: redraw the hints.
  const stopVersionRefresh = detector.onVersionChange(() =>
    suggestionLens.refresh(),
  );
  const forgetClosed = vscode.workspace.onDidCloseTextDocument((document) =>
    suggestions.fileClosed(document.uri.toString()),
  );
  const stopPendingWatch = annotations.onDidChangePending(
    labeling.pendingChanged,
  );
  const stopResolveWatch = annotations.onDidResolve(labeling.resolved);
  // Compared before the startup scan, so the change is known when its count is logged. Only
  // the settings listener below can announce a change, and it exists only once the monitor does.
  const tracker = new DetectorVersionTracker({
    detector,
    store: context.globalState,
    clock: realClock,
    log,
    rescan: () => monitor.rescan(),
  });
  tracker.begin();
  // The index exists before the monitor, whose startup scan forwards synchronously; the
  // scheduler still receives every event first, and an index error can't keep one from it.
  const reportSinkError = (error: unknown): void =>
    log(describeSinkError(error));
  const monitor = startFileEventMonitor(
    fanOutSink([scheduler, importIndex], reportSinkError),
    reportSinkError,
  );
  const workspaceWatcher = startWorkspaceWatcher(importIndex, reportSinkError);
  tracker.startupScheduled(monitor.startupCount);
  // A runtime version change (card 11) or detector switch (card 14): the background detector
  // announces, and the tracker rescans the open files.
  const versionSetting = vscode.workspace.onDidChangeConfiguration((event) => {
    if (
      event.affectsConfiguration(`${SETTINGS_SECTION}.${MOCK_VERSION_SETTING}`)
    ) {
      const next = readMockVersion();
      if ('reason' in next) {
        settingIgnored(
          log,
          'detector version',
          `${next.reason}; keeping ${mock.version}`,
        );
      } else {
        try {
          mock.setVersion(next.version);
        } catch (error) {
          settingIgnored(
            log,
            'detector version',
            `${messageOf(error)}; keeping ${mock.version}`,
          );
        }
      }
    }
    // Card 20: a profile switch changes only what later analyses do (FR-005). It starts nothing;
    // the hints are redrawn, since a result with context shows only under one-hop scope.
    if (
      event.affectsConfiguration(`${SETTINGS_SECTION}.${SCOPE_SETTING}`) ||
      event.affectsConfiguration(`${SETTINGS_SECTION}.${APPLICABILITY_SETTING}`)
    ) {
      reportProfileSettings(log);
      suggestionLens.refresh();
      // Card 21: work waiting for the index's first scan is decided again if one-hop is now off.
      background.contextChanged();
    }
    if (event.affectsConfiguration(`${SETTINGS_SECTION}.${DETECTOR_SETTING}`)) {
      const next = readDetectorMode();
      if ('reason' in next) {
        settingIgnored(
          log,
          'detector mode',
          `${next.reason}; keeping ${detector.mode}`,
        );
      } else if (next.mode !== detector.mode) {
        detector.setMode(next.mode);
        logGate();
      }
    }
  });
  // Card 09's read-only status page; the output channel stays for diagnosis.
  const statusPanel = new BackgroundStatusPanel(
    new BackgroundStatus({
      scheduler,
      cache,
      clock: realClock,
      detector,
      label: () => detector.label,
      tracker,
      limit: DEFAULT_MAX_CONCURRENT,
      oneHop: () => readAnalysisScope() === 'oneHopImports',
      live: {
        status: () => (detector.mode === 'real' ? live.status() : undefined),
        onChange: (listener) => {
          const fromLive = live.onChange(listener);
          const fromMode = detector.onVersionChange(() => listener());
          return () => {
            fromLive();
            fromMode();
          };
        },
      },
    }),
    realClock,
  );
  const showStatus = vscode.commands.registerCommand(
    'technicalcredit.showBackgroundStatus',
    () => statusPanel.show(),
  );
  // Card 15: the only ways to switch paid background calls on or off for this workspace.
  const enableLive = vscode.commands.registerCommand(
    'technicalcredit.enableLiveAnalysis',
    async () => {
      // In memory first, so it takes effect at once; then saved for this workspace.
      live.enable();
      // An explicit action: content interrupted twice gets one more retry.
      scheduler.requeueInterrupted();
      await context.workspaceState.update(LIVE_ENABLED_KEY, true);
      void vscode.window.showInformationMessage(
        'Technical Credit: live background analysis is on for this workspace. Waiting files may now be analysed, which is billed.',
      );
    },
  );
  const disableLive = vscode.commands.registerCommand(
    'technicalcredit.disableLiveAnalysis',
    async () => {
      // Synchronously, before anything is awaited: close the gate in memory, mark running work
      // interrupted, and cancel the analyses that started in real mode (never cached; their
      // content is kept for one retry when live analysis is enabled again). Then save it.
      live.disable();
      detector.cancelLive();
      await context.workspaceState.update(LIVE_ENABLED_KEY, false);
      void vscode.window.showInformationMessage(
        'Technical Credit: live background analysis is off for this workspace.',
      );
    },
  );
  // After fixing a key or the account: reload the key, clear a rejected-key or exhausted state,
  // re-check the usage record, and let waiting work go on. That work may be billed.
  const retryLive = vscode.commands.registerCommand(
    'technicalcredit.retryLiveAnalysis',
    () => {
      reloadCredential();
      live.retry();
      scheduler.requeueInterrupted();
      void vscode.window.showInformationMessage(
        'Technical Credit: retrying live background analysis. Waiting files may now be analysed, which is billed.',
      );
    },
  );
  const trustGranted = vscode.workspace.onDidGrantWorkspaceTrust(() =>
    live.changed(),
  );

  // Stop the events first, then the page, and the channel last, so nothing logs to a closed
  // channel.
  context.subscriptions.push(
    monitor,
    workspaceWatcher,
    { dispose: () => importIndex.dispose() },
    versionSetting,
    showStatus,
    previewSuggestion,
    lensRegistration,
    forgetClosed,
    { dispose: stopPendingWatch },
    { dispose: stopResolveWatch },
    { dispose: stopVersionRefresh },
    suggestionLens,
    enableLive,
    disableLive,
    retryLive,
    trustGranted,
    statusPanel,
    tracker,
    // The suggestion store, scheduler, gate log, live controller and detector, in that order: the
    // same teardown the end-to-end suite runs.
    { dispose: () => background.dispose() },
    adrs,
    channel,
  );
  // Last, so a start that throws earlier keeps the old identity and is detected again (card 11).
  void tracker.confirmStarted();
  // Scopes of an earlier detector id or version can never be read again, and nothing else
  // deletes them. Either mode's current version is kept, so switching mode loses nothing.
  const wanted = new Set(detector.versions);
  void cache
    .prune(
      (scope) =>
        scope.detectorId === detector.id && wanted.has(scope.detectorVersion),
    )
    .then(({ removed, failures }) => {
      if (removed > 0 || failures > 0) {
        log(
          `${new Date(realClock.now()).toISOString()} cache pruned ${removed} old scopes${failures > 0 ? `, ${failures} failed` : ''}`,
        );
      }
    });
  return {
    // Card 20: read at every run, so the manual command follows the switches as they are now.
    dependenciesFor: (fileUri, content) =>
      manualDependencyContext(
        { fileUri, content },
        { scope: readAnalysisScope(), applicability: readApplicability() },
        {
          index: importIndex,
          readText,
          hash: sha256Hex,
          summarise: extractSummary,
          limits: DEFAULT_CONTEXT_LIMITS,
          log: (line) =>
            log(`${new Date(realClock.now()).toISOString()} manual ${line}`),
        },
      ),
  };
}
