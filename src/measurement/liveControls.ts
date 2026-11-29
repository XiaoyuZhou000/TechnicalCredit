import type { DetectorResult } from '@/background/detector/detector';
import { RealDetector } from '@/background/detector/realDetector';
import {
  LiveController,
  MAX_LIVE_TYPES,
  type LiveGateReason,
} from '@/background/live/liveController';
import type { LiveCallError } from '@/background/live/liveErrors';
import { UsageLedger } from '@/background/live/usageLedger';
import type { Clock } from '@/background/scheduler/clock';
import {
  createBudgetClient,
  type UsageClient,
} from '@/measurement/budgetClient';
import { memoryStore } from '@/measurement/liveSample';

/**
 * Card 15 US6: a small live check of the usage controls against the real service. It sends at
 * most `CONTROLS_REQUESTS` requests (one 1-type analysis), and checks the rest without sending:
 * a 4-type file is skipped by the per-analysis cap, and a further analysis is refused by the
 * usage limit, set here to exactly that one analysis. Records metadata only.
 */

/** The requests this check sends when everything works: one type's 8 heuristic calls. */
export const CONTROLS_REQUESTS = 8;
/** The most an approved run may allow (quickstart.md step 4). */
export const MAX_CONTROLS_BUDGET = 24;

export interface ControlsFixtures {
  /** One top-level type. */
  readonly oneType: string;
  /** Four top-level types, over the cap. */
  readonly fourTypes: string;
  /** Another one-type file, for the request the usage limit must refuse. */
  readonly secondOneType: string;
}

export interface LiveControlsConfig {
  /** `callClaude` with SDK retries off; a fake in tests. */
  readonly client: UsageClient;
  /** Maps provider errors as the extension does (`classifyClaudeError`). */
  readonly classify: (error: unknown) => LiveCallError | undefined;
  readonly credentialPresent: boolean;
  /** The approved request budget, enforced in the client wrapper. */
  readonly budget: number;
  readonly clock: Clock;
  readonly fixtures: ControlsFixtures;
}

export interface ControlsStep {
  readonly name: 'one-type' | 'four-types' | 'over-limit';
  readonly outcome: string;
  /** Requests sent during this step. */
  readonly requests: number;
  readonly ledgerUsed: number;
  readonly gate: LiveGateReason | 'open';
}

export interface LiveControlsResult {
  readonly credential: 'present' | 'missing';
  readonly steps: readonly ControlsStep[];
  readonly requests: number;
  readonly refused: number;
  readonly stoppedBy?: 'rate-limit' | 'credential-invalid';
}

function outcomeOf(result: DetectorResult): string {
  if (result.ok) {
    return `done ${result.output.findings.length} findings`;
  }
  return result.failure.kind === 'skipped'
    ? `skipped:${result.failure.reason}`
    : result.failure.kind;
}

export async function runLiveControls(
  config: LiveControlsConfig,
): Promise<LiveControlsResult> {
  if (
    !Number.isInteger(config.budget) ||
    config.budget < CONTROLS_REQUESTS ||
    config.budget > MAX_CONTROLS_BUDGET
  ) {
    throw new Error(
      `live controls budget must be ${CONTROLS_REQUESTS}–${MAX_CONTROLS_BUDGET} requests`,
    );
  }
  // The missing-key path sends nothing at all.
  if (!config.credentialPresent) {
    return { credential: 'missing', steps: [], requests: 0, refused: 0 };
  }

  const { client: budgeted, state } = createBudgetClient(
    config.client,
    config.budget,
  );
  const ledger = new UsageLedger({
    store: memoryStore(),
    windowId: 'live-controls',
    clock: config.clock,
    limit: CONTROLS_REQUESTS,
  });
  const controller = new LiveController({
    clock: config.clock,
    enabled: () => true,
    trusted: () => true,
    credentialPresent: () => true,
    ledger,
  });
  const detector = new RealDetector({
    client: controller.wrap((systemPrompt, userMessage, signal) =>
      budgeted(systemPrompt, userMessage, signal).catch((error: unknown) => {
        throw config.classify(error) ?? error;
      }),
    ),
    adrsFor: () => [],
    clock: config.clock,
    maxTypes: MAX_LIVE_TYPES,
  });

  const steps: ControlsStep[] = [];
  const run = async (
    name: ControlsStep['name'],
    content: string,
    version: number,
  ): Promise<ControlsStep> => {
    const before = state.sent;
    const result = await detector.analyse(
      {
        workspaceId: 'file:///measurement',
        fileUri: `file:///measurement/${name}.java`,
        languageId: 'java',
        version,
        contentHash: `${version}`.padStart(64, '0'),
        content,
      },
      new AbortController().signal,
    );
    const step: ControlsStep = {
      name,
      outcome: outcomeOf(result),
      requests: state.sent - before,
      ledgerUsed: ledger.used(),
      gate: controller.gate().reason ?? 'open',
    };
    steps.push(step);
    return step;
  };

  try {
    const first = await run('one-type', config.fixtures.oneType, 1);
    if (first.gate === 'paused' || state.rateLimited) {
      return result('rate-limit');
    }
    if (first.gate === 'credential-invalid') {
      return result('credential-invalid');
    }
    await run('four-types', config.fixtures.fourTypes, 2);
    await run('over-limit', config.fixtures.secondOneType, 3);
    return result();
  } finally {
    controller.dispose();
  }

  function result(
    stoppedBy?: LiveControlsResult['stoppedBy'],
  ): LiveControlsResult {
    return {
      credential: 'present',
      steps,
      requests: state.sent,
      refused: state.refused,
      ...(stoppedBy !== undefined && { stoppedBy }),
    };
  }
}
