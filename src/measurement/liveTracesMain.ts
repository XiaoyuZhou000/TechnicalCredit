import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';

import type { Clock } from '@/background/scheduler/clock';
import { setExtensionPath } from '@/context/javaParser';
import { MAX_TRACE_BUDGET, runLiveTraces } from '@/measurement/liveTraces';
import { TRACES } from '@/measurement/traces';
import { callClaude } from '@/utils/claude';
import { CLAUDE_MODEL } from '@/utils/claudeConfig';

/**
 * Card 15A, review of PR #19: the opt-in, billed live trace replay. Run only with
 * `npm run measure:live-traces`, `TC_LIVE_MEASURE=1` and an explicit `TC_LIVE_BUDGET`, and only
 * after the person paying has approved that run. Replays `recorded-f5` (real edit timings) on a
 * one-type file at a 10 s and then a 30 s cooldown, with the 3 s quiet period.
 */

const REPO_ROOT = path.join(__dirname, '..');
const FIXTURE = 'OneA.java';
const TRACE = 'recorded-f5';
const COOLDOWNS_MS = [10_000, 30_000];
const QUIET_MS = 3000;
const OUTPUT = path.join(REPO_ROOT, 'measurements/ba-15a-live-traces.json');

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
};

function refuse(reason: string): never {
  console.error(`measure:live-traces refused: ${reason}`);
  process.exit(1);
}

async function main(): Promise<void> {
  if (process.env.TC_LIVE_MEASURE !== '1') {
    refuse('this run is billed; set TC_LIVE_MEASURE=1 once it is approved');
  }
  const raw = process.env.TC_LIVE_BUDGET;
  const requests = raw === undefined ? NaN : Number(raw);
  if (
    !Number.isInteger(requests) ||
    requests < 1 ||
    requests > MAX_TRACE_BUDGET
  ) {
    refuse(
      `set TC_LIVE_BUDGET to the approved request budget, 1–${MAX_TRACE_BUDGET}`,
    );
  }
  const trace = TRACES.find((t) => t.name === TRACE);
  if (trace === undefined) {
    refuse(`trace ${TRACE} not found`);
  }
  setExtensionPath(REPO_ROOT);

  const startedAt = new Date();
  const result = await runLiveTraces({
    trace,
    cooldownsMs: COOLDOWNS_MS,
    quietMs: QUIET_MS,
    fixture: {
      name: FIXTURE,
      content: fs.readFileSync(
        path.join(REPO_ROOT, 'src/test/measurement/fixtures', FIXTURE),
        'utf8',
      ),
    },
    client: (systemPrompt, userMessage, signal, onUsage) =>
      callClaude(systemPrompt, userMessage, signal, onUsage),
    budget: { requests },
    clock: realClock,
    monotonic: () => performance.now(),
    environment: {
      os: `${os.type()} ${os.release()} ${os.arch()}`,
      node: process.version,
      model: CLAUDE_MODEL,
      date: startedAt.toISOString(),
    },
    runId: startedAt.getTime().toString(36),
    log: (line) => console.log(line),
  });

  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `measure:live-traces done: ${result.runs.length} runs, ${result.used.requests}/${requests} requests` +
      (result.stoppedBy === undefined
        ? ''
        : `, stopped by ${result.stoppedBy}`) +
      ` → ${path.relative(REPO_ROOT, OUTPUT)}`,
  );
}

main().catch((error: unknown) => {
  console.error(
    `measure:live-traces failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
