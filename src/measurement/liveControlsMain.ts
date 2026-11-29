import * as fs from 'fs';
import * as path from 'path';

import type { Clock } from '@/background/scheduler/clock';
import { setExtensionPath } from '@/context/javaParser';
import {
  CONTROLS_REQUESTS,
  MAX_CONTROLS_BUDGET,
  runLiveControls,
} from '@/measurement/liveControls';
import { callClaude, credentialPresent } from '@/utils/claude';
import { classifyClaudeError } from '@/utils/claudeErrors';

/**
 * Card 15 US6: the opt-in, billed live check of the usage controls. Run only with
 * `npm run measure:live-controls`, `TC_LIVE_MEASURE=1` and an approved `TC_LIVE_BUDGET` of
 * 8–24, and only after the person paying has approved that run. Without a key it sends nothing
 * and reports that path. Never part of the extension, `npm test` or the compile.
 */

/** The bundle runs from `dist/`, one level below the repository root. */
const REPO_ROOT = path.join(__dirname, '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'src/test/measurement/fixtures');
const OUTPUT = path.join(REPO_ROOT, 'measurements/ba-15-live-controls.json');

/** Four top-level types: over the cap, so it must be skipped with no request. */
const FOUR_TYPES = `package demo;

public class A {}

interface I {}

enum E { ONE }

class B {}
`;

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
};

function refuse(reason: string): never {
  console.error(`measure:live-controls refused: ${reason}`);
  process.exit(1);
}

function readBudget(): number {
  const raw = process.env.TC_LIVE_BUDGET;
  const value = raw === undefined ? NaN : Number(raw);
  if (
    !Number.isInteger(value) ||
    value < CONTROLS_REQUESTS ||
    value > MAX_CONTROLS_BUDGET
  ) {
    refuse(
      `set TC_LIVE_BUDGET to the approved request budget, ${CONTROLS_REQUESTS}–${MAX_CONTROLS_BUDGET}`,
    );
  }
  return value;
}

async function main(): Promise<void> {
  if (process.env.TC_LIVE_MEASURE !== '1') {
    refuse('this run is billed; set TC_LIVE_MEASURE=1 once it is approved');
  }
  const budget = readBudget();
  setExtensionPath(REPO_ROOT);
  const read = (name: string): string =>
    fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');

  const result = await runLiveControls({
    client: (systemPrompt, userMessage, signal, onUsage) =>
      callClaude(systemPrompt, userMessage, signal, onUsage, {
        maxRetries: 0,
      }),
    classify: classifyClaudeError,
    credentialPresent: credentialPresent(),
    budget,
    clock: realClock,
    fixtures: {
      oneType: read('OneA.java'),
      fourTypes: FOUR_TYPES,
      secondOneType: read('OneB.java'),
    },
  });

  if (result.credential === 'missing') {
    console.log(
      'measure:live-controls: no API key configured; 0 requests sent (missing-key path)',
    );
    return;
  }
  const record = { date: new Date().toISOString(), budget, ...result };
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, `${JSON.stringify(record, null, 2)}\n`);
  for (const step of result.steps) {
    console.log(
      `${step.name}: ${step.outcome}, ${step.requests} requests, attempts ${step.attemptsUsed}, gate ${step.gate}`,
    );
  }
  console.log(
    `measure:live-controls done: ${result.requests}/${budget} requests` +
      (result.stoppedBy === undefined
        ? ''
        : `, stopped by ${result.stoppedBy}`) +
      ` → ${path.relative(REPO_ROOT, OUTPUT)}`,
  );
}

main().catch((error: unknown) => {
  console.error(
    `measure:live-controls failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
