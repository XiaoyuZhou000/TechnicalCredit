import { formatIdentity } from '@/background/detector/versionTracker';
import {
  GATE_REASON_TEXT,
  type LiveGateReason,
  type LiveUsage,
} from '@/background/live/liveController';
import type { FileStatus } from '@/background/scheduler/scheduler';
import type { StatusSnapshot } from '@/background/status/backgroundStatus';

export interface RenderOptions {
  /** Per render; the only style block carries it, and the CSP allows nothing else. */
  readonly nonce: string;
  /** Defaults to local `HH:MM:SS`; tests pass a fixed one. */
  readonly formatTime?: (ms: number) => string;
}

/** File URIs come from the user's workspace, so everything shown is escaped. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function localTime(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

function basename(uri: string): string {
  const name = uri.slice(uri.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

const findings = (n: number): string => `${n} finding${n === 1 ? '' : 's'}`;

function versionCell(part?: {
  readonly version: number;
  readonly contentHash: string;
}): string {
  return part === undefined
    ? '—'
    : escapeHtml(`v${part.version} ${part.contentHash.slice(0, 8)}`);
}

function waitingCell(
  file: FileStatus,
  takenAt: number,
  time: (ms: number) => string,
): string {
  if (file.interrupted !== undefined && file.pending === undefined) {
    return 'interrupted · edit the file or run Retry';
  }
  if (file.keptUntil !== undefined) {
    return escapeHtml(`closed · cooldown until ${time(file.keptUntil)}`);
  }
  if (file.pending !== undefined && file.waitingFor === 'labeling') {
    return 'waiting for labeling to finish';
  }
  if (
    file.pending === undefined ||
    file.waitingFor === undefined ||
    file.eligibleAt === undefined
  ) {
    return '—';
  }
  if (file.waitingFor === 'slot') {
    return 'waiting for a free slot';
  }
  if (file.waitingFor === 'live') {
    return 'waiting for live analysis';
  }
  // A passed deadline means the work now waits only for the running request to settle; showing
  // the old time would report a deadline that is no longer what it waits for (PR #12 review).
  if (file.active !== undefined && file.eligibleAt <= takenAt) {
    return 'after running request';
  }
  return escapeHtml(`${file.waitingFor} until ${time(file.eligibleAt)}`);
}

function latestCell(file: FileStatus): string {
  const latest = file.latest;
  if (latest === undefined) {
    return '—';
  }
  if (latest.skipped === 'too-many-types') {
    return escapeHtml(`too large for live analysis (v${latest.version})`);
  }
  if (latest.skipped !== undefined) {
    return escapeHtml(
      `skipped: ${latest.skipped.replace('-', ' ')} (v${latest.version})`,
    );
  }
  if (!latest.ok) {
    return escapeHtml(`failed (v${latest.version})`);
  }
  const state = latest.current ? 'current' : 'stale';
  const source = latest.source === 'cache' ? 'cached' : 'analysed';
  return escapeHtml(
    `${state} · ${source} v${latest.version} · ${findings(latest.findings ?? 0)}`,
  );
}

function versionChangeLine(
  snapshot: StatusSnapshot,
  time: (ms: number) => string,
): string {
  const change = snapshot.versionChange;
  if (change === undefined) {
    return '';
  }
  const files = `${change.scheduled} file${change.scheduled === 1 ? '' : 's'}`;
  return `<p class="change">${escapeHtml(
    `Detector version changed: ${formatIdentity(change.from)} → ${formatIdentity(change.to)} (${change.source}), ${files} scheduled, ${time(change.at)}`,
  )}</p>
`;
}

/** Card 23: the six counts for dependency-triggered work, when the snapshot carries them. */
function dependencyWorkGroup(snapshot: StatusSnapshot): string {
  const work = snapshot.dependencyWork;
  if (work === undefined) {
    return '';
  }
  const rows: readonly (readonly [string, number])[] = [
    ['Queued', work.queued],
    ['Capped (fan-out bound)', work.capped],
    ['Cache hits', work.cacheHits],
    ['Detector calls', work.calls],
    ['Held (waiting to start)', work.held],
    ['Rechecked (inputs changed, no call)', work.rechecked],
  ];
  return `<h2>Dependency-triggered work</h2>
<dl>
${rows.map(([name, value]) => `<dt>${escapeHtml(name)}</dt>\n<dd>${escapeHtml(String(value))}</dd>`).join('\n')}
</dl>
`;
}

function concurrencyLine(snapshot: StatusSnapshot): string {
  const { running, limit } = snapshot.concurrency;
  const of = limit === 0 ? 'no limit' : `${limit}`;
  return `<p>${escapeHtml(`Running: ${running} / ${of}`)}</p>
`;
}

/** Card 15: whether live calls may be made, and if not, why; then the key state and usage. */
function liveLine(
  snapshot: StatusSnapshot,
  time: (ms: number) => string,
): string {
  const live = snapshot.live;
  if (live === undefined) {
    return '';
  }
  const { gate } = live;
  let state = 'Live analysis: on';
  if (!gate.open && gate.reason !== undefined) {
    state = `Live analysis: waiting · ${GATE_REASON_TEXT[gate.reason]}`;
    if (gate.reason === 'off') {
      state = 'Live analysis: off';
    } else if (gate.pausedUntil !== undefined) {
      state += ` until ${time(gate.pausedUntil)}`;
    } else if (gate.resetsAt !== undefined) {
      state += ` until ${time(gate.resetsAt)}`;
    }
  }
  const lines = [`<p class="live">${escapeHtml(state)}</p>`];
  const advice = ADVICE[gate.reason ?? 'open'];
  if (!gate.open && advice !== undefined) {
    lines.push(`<p>${escapeHtml(advice)}</p>`);
  }
  const parts = [`API key: ${live.credential}`];
  if (live.attempts !== undefined) {
    parts.push(`Analyses in the last 24 h: ${usageText(live.attempts)}`);
  }
  if (live.requests !== undefined) {
    parts.push(`Requests: ${usageText(live.requests)}`);
  }
  lines.push(`<p>${escapeHtml(parts.join(' · '))}</p>`);
  return `${lines.join('\n')}\n`;
}

function usageText(usage: LiveUsage): string {
  const reserved = usage.reserved > 0 ? ` (${usage.reserved} reserved)` : '';
  return `${usage.used} / ${usage.limit.toLocaleString('en-US')}${reserved}`;
}

/** Card 15: what the engineer can do about a closed gate, where there is something to do. */
const ADVICE: Partial<Record<LiveGateReason | 'open', string>> = {
  'credential-invalid':
    'The API key was rejected. Fix ANTHROPIC_API_KEY in .env and run "Technical Credit: Retry Live Background Analysis", or set technicalcredit.background.detector to "mock" to keep using the mock detector.',
  'credential-missing':
    'No API key is configured. Add ANTHROPIC_API_KEY to .env and run "Technical Credit: Retry Live Background Analysis", or set technicalcredit.background.detector to "mock".',
  'allowance-exhausted':
    'The account\'s credit or allowance is used up. Once it is topped up, run "Technical Credit: Retry Live Background Analysis" (this may trigger billed analysis).',
  'quota-unavailable':
    'The shared usage record could not be read or saved, so no paid call is made. It is checked again every 30 s, or run "Technical Credit: Retry Live Background Analysis".',
};

function row(
  file: FileStatus,
  takenAt: number,
  time: (ms: number) => string,
): string {
  const name = escapeHtml(basename(file.fileUri));
  const location = escapeHtml(file.fileUri);
  return `<tr>
<td><span class="name">${name}</span><br><span class="uri">${location}</span></td>
<td>${versionCell(file.active)}</td>
<td>${versionCell(file.pending)}</td>
<td>${waitingCell(file, takenAt, time)}</td>
<td>${latestCell(file)}</td>
</tr>`;
}

/**
 * The whole page as one HTML string. Pure, so card 09's tests check it offline. It has no
 * scripts, forms or inputs: with nothing to click, the page can only show, never act.
 */
export function renderStatusHtml(
  snapshot: StatusSnapshot,
  options: RenderOptions,
): string {
  const time = options.formatTime ?? localTime;
  const nonce = escapeHtml(options.nonce);
  const s = snapshot.session;
  const counters: readonly (readonly [string, number])[] = [
    ['Analyses', s.analyses],
    ['Skipped (no call)', s.skipped],
    ['Follow-ups', s.followUps],
    ['Repeats ignored', s.repeats],
    ['Cache hits', s.cacheHits],
    ['Cache misses', s.cacheMisses],
    ['Results stored', s.cacheStored],
  ];
  const body =
    snapshot.files.length === 0
      ? '<p class="empty">No Java files tracked yet</p>'
      : `<table>
<thead><tr><th>File</th><th>Running</th><th>Waiting</th><th>Waiting for</th><th>Latest result</th></tr></thead>
<tbody>
${snapshot.files.map((file) => row(file, snapshot.takenAt, time)).join('\n')}
</tbody>
</table>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'">
<title>Technical Credit: Background Status</title>
<style nonce="${nonce}">
body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 0 1em; }
.label { display: inline-block; padding: 2px 8px; border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
dl { display: grid; grid-template-columns: max-content max-content; gap: 2px 1em; }
dt { opacity: 0.8; }
dd { margin: 0; font-weight: bold; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); vertical-align: top; }
.uri { opacity: 0.7; font-size: 0.85em; }
.empty { opacity: 0.8; }
.change { font-weight: bold; }
.live { font-weight: bold; }
</style>
</head>
<body>
<h1>Background status</h1>
<p><span class="label">${escapeHtml(snapshot.label)}</span> ${escapeHtml(snapshot.detector)} · updated ${escapeHtml(time(snapshot.takenAt))}</p>
${versionChangeLine(snapshot, time)}${liveLine(snapshot, time)}${concurrencyLine(snapshot)}<dl>
${counters.map(([name, value]) => `<dt>${escapeHtml(name)}</dt>\n<dd>${value}</dd>`).join('\n')}
</dl>
${dependencyWorkGroup(snapshot)}${body}
</body>
</html>`;
}
