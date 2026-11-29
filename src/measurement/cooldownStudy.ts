import { runTrace, sha8Of } from '@/measurement/replay';
import { STUDY_TRACES, type EditTrace } from '@/measurement/traces';

/**
 * Card 15A, review of PR #19: compares candidate cooldowns at the 3 s quiet period on the
 * metric that matters, the time from a pause in editing until the current result for that
 * content exists, alongside Claude requests and tokens. Offline, through the real scheduler,
 * with detector time and token use taken from the live sample of 2026-11-28.
 */

/** Where the committed study lives, relative to the repository root. */
export const STUDY_FILE = 'measurements/ba-15a-cooldown.json';

export const STUDY_QUIET_MS = 3000;
export const STUDY_COOLDOWNS_MS: readonly number[] = [
  0, 5000, 10_000, 15_000, 20_000, 30_000, 60_000,
];

/**
 * A pause is a change followed by at least this long without another one, or the end of the
 * trace: long enough that a developer has stopped to look.
 */
export const PAUSE_MS = 10_000;

/** One request per heuristic category per top-level type (no ADRs). */
const REQUESTS_PER_TYPE = 8;

/** Mean tokens per type in the live sample: 55 401 input and 12 139 output over 7 types. */
const INPUT_TOKENS_PER_TYPE = 7914;
const OUTPUT_TOKENS_PER_TYPE = 1734;

export interface FileProfile {
  readonly name: string;
  readonly types: number;
  /** Detector time for one analysis of the file. */
  readonly serviceMs: number;
}

/**
 * From the live sample: the two one-type files took 9 070 and 8 567 ms (mean 8 819), and the
 * three-type file 22 539 ms.
 */
export const FILE_PROFILES: readonly FileProfile[] = [
  { name: '1-type file', types: 1, serviceMs: 8819 },
  { name: '3-type file', types: 3, serviceMs: 22_539 },
];

export interface PauseResult {
  readonly trace: string;
  readonly atMs: number;
  /** `null` when the next edit came before any current result for this content. */
  readonly toCurrentMs: number | null;
}

export interface StudyRow {
  readonly profile: string;
  readonly cooldownMs: number;
  readonly calls: number;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly pauses: number;
  /** Pauses that saw a current result before the next edit. */
  readonly served: number;
  /** Over served pauses; `null` if none were. */
  readonly medianToCurrentMs: number | null;
  readonly worstToCurrentMs: number | null;
  readonly perPause: readonly PauseResult[];
}

export interface StudyTable {
  readonly note: string;
  readonly quietMs: number;
  readonly pauseMs: number;
  readonly profiles: readonly FileProfile[];
  readonly rows: readonly StudyRow[];
}

/** The trace's pauses: changes with at least `PAUSE_MS` before the next change, or none. */
export function pausesOf(
  trace: EditTrace,
  hash8: (contentId: string) => string = sha8Of,
): { atMs: number; sha8: string; untilMs: number }[] {
  const changes = trace.events
    .filter((e) => e.kind !== 'save')
    .sort((a, b) => a.atMs - b.atMs);
  return changes.flatMap((event, i) => {
    const next = changes[i + 1]?.atMs ?? Number.POSITIVE_INFINITY;
    return next - event.atMs >= PAUSE_MS
      ? [{ atMs: event.atMs, sha8: hash8(event.contentId), untilMs: next }]
      : [];
  });
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** One file profile at one cooldown, over every study trace. */
export async function studyRow(
  profile: FileProfile,
  cooldownMs: number,
  traces: readonly EditTrace[] = STUDY_TRACES,
): Promise<StudyRow> {
  let calls = 0;
  const perPause: PauseResult[] = [];
  for (const trace of traces) {
    const run = await runTrace(
      trace,
      STUDY_QUIET_MS,
      cooldownMs,
      profile.serviceMs,
    );
    calls += run.calls;
    for (const pause of pausesOf(trace)) {
      const hit = run.currents.find(
        (c) =>
          c.sha8 === pause.sha8 &&
          c.atMs >= pause.atMs &&
          c.atMs < pause.untilMs,
      );
      perPause.push({
        trace: trace.name,
        atMs: pause.atMs,
        toCurrentMs: hit === undefined ? null : hit.atMs - pause.atMs,
      });
    }
  }
  const served = perPause
    .map((p) => p.toCurrentMs)
    .filter((ms): ms is number => ms !== null);
  return {
    profile: profile.name,
    cooldownMs,
    calls,
    requests: calls * profile.types * REQUESTS_PER_TYPE,
    inputTokens: calls * profile.types * INPUT_TOKENS_PER_TYPE,
    outputTokens: calls * profile.types * OUTPUT_TOKENS_PER_TYPE,
    pauses: perPause.length,
    served: served.length,
    medianToCurrentMs: median(served),
    worstToCurrentMs: served.length === 0 ? null : Math.max(...served),
    perPause,
  };
}

/** Every file profile × candidate cooldown, in a fixed order. */
export async function runCooldownStudy(): Promise<StudyTable> {
  const rows: StudyRow[] = [];
  for (const profile of FILE_PROFILES) {
    for (const cooldownMs of STUDY_COOLDOWNS_MS) {
      rows.push(await studyRow(profile, cooldownMs));
    }
  }
  return {
    note: 'Offline, real scheduler, 3 s quiet period; detector time and tokens per type from the live sample of 2026-11-28 (card 15A)',
    quietMs: STUDY_QUIET_MS,
    pauseMs: PAUSE_MS,
    profiles: FILE_PROFILES,
    rows,
  };
}

/** Stable, readable JSON with a final newline, as committed. */
export function studyTableJson(table: StudyTable): string {
  return `${JSON.stringify(table, null, 2)}\n`;
}
