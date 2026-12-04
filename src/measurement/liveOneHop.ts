import { assembleBackground } from '@/background/assembly';
import { sha256Hex } from '@/background/cache/resultCache';
import type { CacheStore } from '@/background/cache/resultCache';
import { DEFAULT_MOCK_VERSION } from '@/background/detector/mockDetector';
import { fanOutSink } from '@/background/events/fanOutSink';
import {
  FileEventHandler,
  type MonitoredDocument,
} from '@/background/events/fileEvents';
import { WorkspaceIndex } from '@/background/imports/workspaceIndex';
import type { LiveCallError } from '@/background/live/liveErrors';
import { MemoryQuotaStore } from '@/background/live/quotaStore';
import type { Clock } from '@/background/scheduler/clock';
import { extractOutline } from '@/context/javaParser';
import {
  createBudgetClient,
  type UsageClient,
} from '@/measurement/budgetClient';

/**
 * MFTC-24 (clarification Q1): the one approved real-mode run of the one-hop flow. It opens A,
 * which imports B, through the production assembly with the card 19 index and one-hop scope,
 * then changes B and waits for A's dependency-triggered analysis. At most `budget` requests,
 * enforced in the client wrapper; it stops at the first rate limit or refusal and never retries.
 * Records metadata only: counts, kinds, booleans and hash prefixes.
 */

/** Two analyses of a one-type file, 8 heuristic requests each. */
export const ONE_HOP_REQUESTS = 16;
/** The most an approved run may allow (constitution V). */
export const MAX_ONE_HOP_BUDGET = 24;

export interface OneHopFixtures {
  /** A: one top-level type that imports B. */
  readonly a: string;
  /** B: the imported type. */
  readonly b: string;
  /** B with a public member renamed, so its summary and A's fingerprint change. */
  readonly bEdited: string;
}

export interface LiveOneHopConfig {
  /** `callClaude` with SDK retries off; a fake in tests. */
  readonly client: UsageClient;
  /** Maps provider errors as the extension does (`classifyClaudeError`). */
  readonly classify: (error: unknown) => LiveCallError | undefined;
  readonly credentialPresent: boolean;
  /** The approved request budget, enforced in the client wrapper. */
  readonly budget: number;
  readonly clock: Clock;
  readonly fixtures: OneHopFixtures;
}

export interface OneHopStep {
  readonly name: 'first-analysis' | 'after-b-change';
  /** The outcome's kind, e.g. `done 2 findings`, `skipped:inputs-changed`, `failed`. */
  readonly outcome: string;
  /** Requests sent during this step. */
  readonly requests: number;
  /** What the context builder reported: summaries built and their size in characters. */
  readonly dependencies: { readonly count: number; readonly chars: number };
  /** Whether every request in the step carried the dependency section. */
  readonly contextSent: boolean;
  /** Whether a finding names B's type: a boolean, never the text. */
  readonly namesImportedType: boolean;
  /** The first 8 characters of A's analysis fingerprint. */
  readonly fingerprintPrefix: string | null;
}

export interface LiveOneHopResult {
  readonly credential: 'present' | 'missing';
  readonly budget: number;
  readonly steps: readonly OneHopStep[];
  readonly requests: number;
  readonly stoppedBy?: 'rate-limit' | 'budget' | 'timeout';
}

const ROOT = 'file:///live-one-hop';
const A_URI = `${ROOT}/shop/Checkout.java`;
const B_URI = `${ROOT}/shop/domain/Cart.java`;
const SECTION = 'Dependency context (read-only;';
/** Wall-clock (or fake-clock) bound on one step, past A's quiet period and cooldown. */
const STEP_TIMEOUT_MS = 180_000;
const POLL_MS = 100;

function memoryCache(): CacheStore {
  const values = new Map<string, string>();
  return {
    get: (key) => {
      const json = values.get(key);
      return json === undefined ? undefined : (JSON.parse(json) as unknown);
    },
    update: (key, value) => {
      if (value === undefined) {
        values.delete(key);
      } else {
        values.set(key, JSON.stringify(value));
      }
      return Promise.resolve();
    },
  };
}

/** The outcome's kind only: a failure's message could quote the provider, so it is dropped. */
function kindOf(outcome: string): string {
  if (outcome.startsWith('failed')) {
    return 'failed';
  }
  if (outcome.startsWith('skipped: ')) {
    return `skipped:${outcome.slice('skipped: '.length).split(' ').join('-')}`;
  }
  return outcome;
}

export async function runLiveOneHop(
  config: LiveOneHopConfig,
): Promise<LiveOneHopResult> {
  const { budget, clock, fixtures } = config;
  if (
    !Number.isInteger(budget) ||
    budget < ONE_HOP_REQUESTS ||
    budget > MAX_ONE_HOP_BUDGET
  ) {
    throw new Error(
      `live one-hop budget must be ${ONE_HOP_REQUESTS}–${MAX_ONE_HOP_BUDGET} requests`,
    );
  }
  // The missing-key path sends nothing at all.
  if (!config.credentialPresent) {
    return { credential: 'missing', budget, steps: [], requests: 0 };
  }

  const { client: budgeted, state } = createBudgetClient(config.client, budget);
  let withSection = 0;
  let withoutSection = 0;
  const client = (system: string, user: string, signal: AbortSignal) => {
    if (user.includes(SECTION)) {
      withSection++;
    } else {
      withoutSection++;
    }
    return budgeted(system, user, signal).catch((error: unknown) => {
      throw config.classify(error) ?? error;
    });
  };

  const disk = new Map([
    [A_URI, fixtures.a],
    [B_URI, fixtures.b],
  ]);
  const logs: string[] = [];
  const log = (line: string): void => {
    logs.push(line);
  };
  const index = new WorkspaceIndex({
    reader: {
      stat: (uri) => Promise.resolve(disk.get(uri)?.length),
      read: (uri) => Promise.resolve(disk.get(uri)),
    },
    outline: extractOutline,
    hash: sha256Hex,
    now: () => clock.now(),
    log,
  });
  const doc: MonitoredDocument = {
    uri: { scheme: 'file', toString: () => A_URI },
    languageId: 'java',
    version: 1,
    getText: () => fixtures.a,
  };
  const assembly = assembleBackground({
    clock,
    monotonicNow: () => clock.now(),
    log,
    cacheStore: memoryCache(),
    quotaStore: new MemoryQuotaStore(),
    windowId: 'live-one-hop',
    liveEnabled: () => true,
    trusted: () => true,
    credentialPresent: () => true,
    client,
    adrsFor: () => [],
    fileNameOf: (uri) => uri.slice(ROOT.length + 1),
    mode: 'real',
    mockVersion: DEFAULT_MOCK_VERSION,
    workspaceIdOf: () => ROOT,
    context: {
      index,
      // Only A is open, and its text is the disk's.
      readText: (uri) => Promise.resolve(disk.get(uri)),
      scope: () => 'oneHopImports',
    },
  });
  const sinkErrors: unknown[] = [];
  const events = new FileEventHandler<MonitoredDocument>({
    sink: fanOutSink([assembly.scheduler, index], (error) =>
      sinkErrors.push(error),
    ),
    now: () => clock.now(),
    workspaceIdOf: () => ROOT,
    onSinkError: (error) => sinkErrors.push(error),
  });

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      clock.setTimeout(resolve, ms);
    });
  const bType = /class (\w+)/.exec(fixtures.b)?.[1] ?? '';
  const steps: OneHopStep[] = [];

  /** Waits until A has started one more request and has nothing running or pending. */
  const step = async (name: OneHopStep['name']): Promise<boolean> => {
    const sentBefore = state.sent;
    const sectionBefore = withSection;
    const plainBefore = withoutSection;
    const logsBefore = logs.length;
    const startedBefore = assembly.scheduler.stats().started;
    const deadline = clock.now() + STEP_TIMEOUT_MS;
    for (;;) {
      await sleep(POLL_MS);
      const file = assembly.scheduler.fileState(ROOT, A_URI);
      if (
        assembly.scheduler.stats().started > startedBefore &&
        file?.active === undefined &&
        file?.pending === undefined
      ) {
        break;
      }
      if (clock.now() >= deadline) {
        return false;
      }
    }
    const lines = logs.slice(logsBefore);
    const last = (pattern: RegExp): RegExpExecArray | undefined =>
      lines
        .map((line) => pattern.exec(line))
        .filter((match): match is RegExpExecArray => match !== null)
        .at(-1);
    // The scheduler's settle line for A: `<detector> <outcome> #<n> v<version> …<A>`.
    const outcome = lines
      .filter((line) => line.endsWith(` ${A_URI}`))
      .map((line) =>
        / (done \d+ findings|failed|skipped: [a-z ]+|timeout|cancelled) #\d+ v\d+ \S+$/.exec(
          line,
        ),
      )
      .filter((match): match is RegExpExecArray => match !== null)
      .at(-1);
    const built = last(/: built (\d+) summaries, (\d+) chars/);
    const fingerprint = last(/ deps=\d+ fp ([0-9a-f]{8}) /);
    const suggestions = assembly.suggestions.suggestionsFor({
      fileUri: A_URI,
      contentHash: sha256Hex(fixtures.a),
      detectorVersion: assembly.detector.version,
      lineCount: fixtures.a.split('\n').length,
    });
    const sent = withSection - sectionBefore;
    steps.push({
      name,
      outcome: kindOf(outcome?.[1] ?? 'none'),
      requests: state.sent - sentBefore,
      dependencies: {
        count: Number(built?.[1] ?? 0),
        chars: Number(built?.[2] ?? 0),
      },
      contextSent: sent > 0 && withoutSection === plainBefore,
      namesImportedType:
        bType !== '' && JSON.stringify(suggestions).includes(bType),
      fingerprintPrefix: fingerprint?.[1] ?? null,
    });
    return true;
  };

  const result = (
    stoppedBy?: LiveOneHopResult['stoppedBy'],
  ): LiveOneHopResult => ({
    credential: 'present',
    budget,
    steps,
    requests: state.sent,
    ...(stoppedBy !== undefined && { stoppedBy }),
  });
  const stopped = (): LiveOneHopResult['stoppedBy'] =>
    state.rateLimited ? 'rate-limit' : state.refused > 0 ? 'budget' : undefined;

  try {
    index.folderScanned(ROOT, [A_URI, B_URI], false);
    await index.settled();
    events.opened(doc);
    if (!(await step('first-analysis'))) {
      return result('timeout');
    }
    if (stopped() !== undefined) {
      return result(stopped());
    }
    disk.set(B_URI, fixtures.bEdited);
    index.fileChanged(B_URI);
    await index.settled();
    if (!(await step('after-b-change'))) {
      return result('timeout');
    }
    return result(stopped());
  } finally {
    events.stop();
    assembly.dispose();
    index.dispose();
  }
}
