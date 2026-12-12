import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import type { Clock } from '@/background/scheduler/clock';
import { setExtensionPath } from '@/context/javaParser';
import {
  MAX_ONE_HOP_BUDGET,
  ONE_HOP_REQUESTS,
  runLiveOneHop,
} from '@/measurement/liveOneHop';
import { callClaude, credentialPresent } from '@/utils/claude';
import { classifyClaudeError } from '@/utils/claudeErrors';

/**
 * MFTC-24 (clarification Q1): the opt-in, billed one-hop run. Run only with
 * `npm run measure:live-one-hop`, `TC_LIVE_MEASURE=1` and an approved `TC_LIVE_BUDGET` of
 * 16–24, and only after the person paying has approved that run. Without a key it sends nothing
 * and records that path. Never part of the extension, `npm test` or the compile.
 */

/** The bundle runs from `dist/`, one level below the repository root. */
const REPO_ROOT = path.join(__dirname, '..');
const FIXTURE_DIR = path.join(
  REPO_ROOT,
  'src/test/measurement/fixtures/onehop',
);
const OUTPUT = path.join(REPO_ROOT, 'measurements/mftc-24-live-one-hop.json');

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
};

function refuse(reason: string): never {
  console.error(`measure:live-one-hop refused: ${reason}`);
  process.exit(1);
}

function readBudget(): number {
  const raw = process.env.TC_LIVE_BUDGET;
  const value = raw === undefined ? NaN : Number(raw);
  if (
    !Number.isInteger(value) ||
    value < ONE_HOP_REQUESTS ||
    value > MAX_ONE_HOP_BUDGET
  ) {
    refuse(
      `set TC_LIVE_BUDGET to the approved request budget, ${ONE_HOP_REQUESTS}–${MAX_ONE_HOP_BUDGET}`,
    );
  }
  return value;
}

function commit(): string {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: REPO_ROOT })
      .toString()
      .trim();
  } catch {
    return 'unknown';
  }
}

async function main(): Promise<void> {
  if (process.env.TC_LIVE_MEASURE !== '1') {
    refuse('this run is billed; set TC_LIVE_MEASURE=1 once it is approved');
  }
  const budget = readBudget();
  setExtensionPath(REPO_ROOT);
  const read = (name: string): string =>
    fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');

  const result = await runLiveOneHop({
    client: (systemPrompt, userMessage, signal, onUsage) =>
      callClaude(systemPrompt, userMessage, signal, onUsage, {
        maxRetries: 0,
      }),
    classify: classifyClaudeError,
    credentialPresent: credentialPresent(),
    budget,
    clock: realClock,
    fixtures: {
      a: read('Checkout.java'),
      b: read('Cart.java'),
      bEdited: read('CartEdited.java'),
    },
  });

  const record = {
    date: new Date().toISOString(),
    commit: commit(),
    ...result,
  };
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, `${JSON.stringify(record, null, 2)}\n`);
  if (result.credential === 'missing') {
    console.log(
      'measure:live-one-hop: no API key configured; 0 requests sent (missing-key path)',
    );
    return;
  }
  for (const step of result.steps) {
    console.log(
      `${step.name}: ${step.outcome}, ${step.requests} requests, context ${step.contextSent ? 'sent' : 'not sent'} (${step.dependencies.count} summaries, ${step.dependencies.chars} chars), fp ${step.fingerprintPrefix ?? 'none'}`,
    );
  }
  console.log(
    `measure:live-one-hop done: ${result.requests}/${budget} requests` +
      (result.stoppedBy === undefined
        ? ''
        : `, stopped by ${result.stoppedBy}`) +
      ` → ${path.relative(REPO_ROOT, OUTPUT)}`,
  );
}

main().catch((error: unknown) => {
  console.error(
    `measure:live-one-hop failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
