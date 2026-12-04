import { ResultCache, sha256Hex } from '@/background/cache/resultCache';
import {
  failureFromAbort,
  type AnalysisGuard,
  type Detector,
  type DetectorInput,
  type DetectorResult,
} from '@/background/detector/detector';
import type { FileSnapshot } from '@/background/events/fileEvents';
import {
  Scheduler,
  type ContextStatus,
  type DeliveredResult,
  type SchedulerOptions,
  type SettledRequest,
} from '@/background/scheduler/scheduler';
import { analysisFingerprint } from '@/context/dependencyContext/fingerprint';
import type {
  ContextIdentity,
  ContextSelection,
} from '@/context/dependencyContext/types';
import { CONTEXT_VERSION } from '@/context/dependencyContext/version';
import { createFakeTimers } from '@/test/background/fakeTimers';
import {
  createMemoryCacheStore,
  type MemoryCacheStore,
} from '@/test/background/memoryCacheStore';

/**
 * Card 21: a scheduler over a scripted detector and an in-memory cache, with a `selectContext`
 * a test controls, for the dependency-aware cache suites. Offline only.
 */

export const W = 'file:///w';
export const A_URI = 'file:///w/app/A.java';
export const B_URI = 'file:///w/domain/B.java';
export const C_URI = 'file:///w/domain/C.java';

export const HASH = {
  B1: '1'.repeat(64),
  B2: '2'.repeat(64),
  C1: 'c'.repeat(64),
} as const;

export function snapshot(
  content: string,
  overrides: Partial<FileSnapshot> = {},
): FileSnapshot {
  return {
    workspaceId: W,
    fileUri: A_URI,
    languageId: 'java',
    version: 1,
    content,
    trigger: 'edit',
    observedAt: 0,
    ...overrides,
  };
}

/** A selection of the given (URI, hash) pairs for content `content`, fingerprinted for real. */
export function selectionFor(
  content: string,
  pairs: readonly (readonly [string, string])[],
  overrides: Partial<Omit<ContextSelection, 'fingerprint'>> = {},
): ContextSelection {
  const base = {
    candidates: pairs.map(([uri, contentHash], i) => ({
      uri,
      contentHash,
      workspaceId: W,
      firstImportLine: i + 2,
    })),
    omitted: {},
    indexIncomplete: false,
    scope: 'oneHopImports' as const,
    ...overrides,
  };
  return {
    ...base,
    fingerprint: analysisFingerprint(sha256Hex(content), base, CONTEXT_VERSION),
  };
}

export interface Call {
  readonly input: DetectorInput;
  /** Card 23: the guard the scheduler handed over, if any; the scripted detector never asks it. */
  readonly guard?: AnalysisGuard;
  resolve(result: DetectorResult): void;
}

export class ScriptedDetector implements Detector {
  readonly id = 'scripted';
  readonly version = '1';
  readonly calls: Call[] = [];

  analyse(
    input: DetectorInput,
    signal: AbortSignal,
    guard?: AnalysisGuard,
  ): Promise<DetectorResult> {
    return new Promise((resolve) => {
      this.calls.push({ input, resolve, ...(guard && { guard }) });
      signal.addEventListener(
        'abort',
        () => resolve(failureFromAbort(signal)),
        { once: true },
      );
    });
  }
}

/** A success with one finding, optionally carrying the context identity a real run reports. */
export function ok(context?: ContextIdentity): DetectorResult {
  return {
    ok: true,
    output: {
      detectorId: 'scripted',
      detectorVersion: '1',
      findings: [
        {
          line: 0,
          result: {
            is_tc_candidate: true,
            category: 'modularity',
            benefit: 'b',
            conditions: 'c',
            signals: ['s'],
            not_tc_reason: null,
          },
        },
      ],
      ...(context === undefined ? {} : { context }),
    },
  };
}

/** The identity a real run reports for `selection`, with the hashes it actually read. */
export function identity(
  selection: ContextSelection,
  read: readonly (string | null)[] = selection.candidates.map(
    (c) => c.contentHash,
  ),
): ContextIdentity {
  const pairs = selection.candidates.map((c, i) => ({
    uri: c.uri,
    contentHash: read[i] ?? null,
  }));
  return {
    scope: 'oneHopImports',
    summarised: pairs.flatMap((p) =>
      p.contentHash === null
        ? []
        : [{ uri: p.uri, contentHash: p.contentHash }],
    ),
    omitted: selection.omitted,
    read: pairs,
    changed: pairs.filter(
      (p, i) =>
        p.contentHash !== null &&
        p.contentHash !== selection.candidates[i]?.contentHash,
    ).length,
    unreadable: pairs.filter((p) => p.contentHash === null).length,
  };
}

export function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface Harness {
  readonly scheduler: Scheduler;
  readonly detector: ScriptedDetector;
  readonly store: MemoryCacheStore & { gets: number; updates: number };
  readonly clock: ReturnType<typeof createFakeTimers>;
  readonly lines: string[];
  readonly events: SettledRequest[];
  readonly deliveries: DeliveredResult[];
  readonly protectCalls: string[];
}

/** A counting view over a shared memory store, so two harnesses can share one cache. */
function counting(
  inner: MemoryCacheStore,
): MemoryCacheStore & { gets: number; updates: number } {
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
    keys: () => inner.keys(),
    rawSet: (key: string, value: unknown) => inner.rawSet(key, value),
  };
  return store;
}

export function harness(
  select: (
    fileUri: string,
    contentHash: string,
    purpose: 'decision' | 'protect',
  ) => ContextSelection | undefined,
  options: {
    readonly store?: MemoryCacheStore;
    readonly cooldownMs?: number;
    readonly maxConcurrent?: number;
    readonly indexWait?: SchedulerOptions['indexWait'];
    /** Card 22: the timing and fan-out suites set these; card 21's keep the defaults. */
    readonly quietMs?: number;
    readonly maxFanOut?: number;
    readonly admission?: SchedulerOptions['admission'];
    /** Card 23: also hears every delivery, e.g. a real suggestion store. */
    readonly onDelivery?: (delivery: DeliveredResult) => void;
    /** Card 25: whether one-hop context applies now; absent keeps every earlier suite as it was. */
    readonly contextStatus?: (
      fileUri: string,
      contentHash: string,
    ) => ContextStatus;
  } = {},
): Harness {
  const detector = new ScriptedDetector();
  const store = counting(options.store ?? createMemoryCacheStore());
  const clock = createFakeTimers();
  const lines: string[] = [];
  const events: SettledRequest[] = [];
  const deliveries: DeliveredResult[] = [];
  const protectCalls: string[] = [];
  const { contextStatus } = options;
  const scheduler = new Scheduler({
    inner: { submit: () => {}, closed: () => {} },
    detector,
    cache: new ResultCache({ store, now: () => 0 }),
    hash: sha256Hex,
    log: (line) => lines.push(line),
    clock,
    quietMs: options.quietMs ?? 0,
    cooldownMs: options.cooldownMs ?? 0,
    maxConcurrent: options.maxConcurrent ?? 0,
    onSettled: (event) => events.push(event),
    onDelivery: (delivery) => {
      deliveries.push(delivery);
      options.onDelivery?.(delivery);
    },
    selectContext: (snapshot, purpose) => {
      if (purpose === 'protect') {
        protectCalls.push(snapshot.contentHash);
      }
      return select(snapshot.fileUri, snapshot.contentHash, purpose);
    },
    ...(options.indexWait === undefined
      ? {}
      : { indexWait: options.indexWait }),
    ...(options.maxFanOut === undefined
      ? {}
      : { maxFanOut: options.maxFanOut }),
    ...(options.admission === undefined
      ? {}
      : { admission: options.admission }),
    ...(contextStatus !== undefined && {
      contextStatus: (snapshot: { fileUri: string; contentHash: string }) =>
        contextStatus(snapshot.fileUri, snapshot.contentHash),
    }),
  });
  return {
    scheduler,
    detector,
    store,
    clock,
    lines,
    events,
    deliveries,
    protectCalls,
  };
}

export function has(lines: readonly string[], text: string): boolean {
  return lines.some((line) => line.includes(text));
}
