import { BackgroundDetector } from '@/background/detector/backgroundDetector';
import type { DetectorResult } from '@/background/detector/detector';
import { MockDetector } from '@/background/detector/mockDetector';
import { RealDetector } from '@/background/detector/realDetector';
import {
  GATE_REASON_TEXT,
  LiveController,
  MAX_LIVE_TYPES,
  RESERVE_PER_ANALYSIS,
  type LiveGateReason,
} from '@/background/live/liveController';
import type { LiveCallError } from '@/background/live/liveErrors';
import { QuotaLedger } from '@/background/live/quotaLedger';
import { MemoryQuotaStore } from '@/background/live/quotaStore';
import type { Clock } from '@/background/scheduler/clock';
import {
  createBudgetClient,
  type UsageClient,
} from '@/measurement/budgetClient';

/**
 * Card 15: a small live check of the usage controls against the real service, through the real
 * background detector in real mode. It checks that a 4-type file is skipped by the per-analysis
 * cap and costs no attempt, then sends at most `CONTROLS_REQUESTS` requests (one 1-type analysis,
 * one paid attempt), then checks that a further analysis is refused because the attempt limit,
 * set here to 1, is used up. Records metadata only.
 */

/** The requests this check sends when everything works: one type's 8 heuristic calls. */
export const CONTROLS_REQUESTS = 8;
/** The most an approved run may allow (ARCHITECTURE.md, "Live usage controls (card 15)"). */
export const MAX_CONTROLS_BUDGET = 24;

export interface ControlsFixtures {
  /** One top-level type. */
  readonly oneType: string;
  /** Four top-level types, over the cap. */
  readonly fourTypes: string;
  /** Another one-type file, which the used-up attempt limit must refuse. */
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
  /** Paid attempts counted after this step. */
  readonly attemptsUsed: number;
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
  const ledger = new QuotaLedger({
    store: new MemoryQuotaStore(),
    windowId: 'live-controls',
    clock: config.clock,
    attemptLimit: 1,
    reservePerAnalysis: RESERVE_PER_ANALYSIS,
  });
  const controller = new LiveController({
    clock: config.clock,
    enabled: () => true,
    trusted: () => true,
    credentialPresent: () => true,
    ledger,
  });
  const detector = new BackgroundDetector({
    mock: new MockDetector({ timers: config.clock, delayMs: 0 }),
    real: new RealDetector({
      client: controller.wrap((systemPrompt, userMessage, signal) =>
        budgeted(systemPrompt, userMessage, signal).catch((error: unknown) => {
          throw config.classify(error) ?? error;
        }),
      ),
      adrsFor: () => [],
      clock: config.clock,
      maxTypes: MAX_LIVE_TYPES,
    }),
    mode: 'real',
    liveCalls: () => {
      const gate = controller.gate();
      return gate.reason === undefined
        ? { permitted: true }
        : { permitted: false, reason: GATE_REASON_TEXT[gate.reason] };
    },
    liveSession: () => controller.begin(),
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
    // Lets the analysis give back its reservation before the next step is admitted.
    await new Promise<void>((resolve) => setImmediate(resolve));
    ledger.invalidate();
    const step: ControlsStep = {
      name,
      outcome: outcomeOf(result),
      requests: state.sent - before,
      attemptsUsed: ledger.view().attemptsUsed,
      gate: controller.gate().reason ?? 'open',
    };
    steps.push(step);
    return step;
  };

  const result = (
    stoppedBy?: LiveControlsResult['stoppedBy'],
  ): LiveControlsResult => ({
    credential: 'present',
    steps,
    requests: state.sent,
    refused: state.refused,
    ...(stoppedBy !== undefined && { stoppedBy }),
  });

  try {
    // First, while the one attempt is still free: admitted, but skipped before any request.
    await run('four-types', config.fixtures.fourTypes, 1);
    const paid = await run('one-type', config.fixtures.oneType, 2);
    if (paid.gate === 'paused' || state.rateLimited) {
      return result('rate-limit');
    }
    if (paid.gate === 'credential-invalid') {
      return result('credential-invalid');
    }
    await run('over-limit', config.fixtures.secondOneType, 3);
    return result();
  } finally {
    controller.dispose();
    detector.dispose();
  }
}
