import type {
  IndexEntry,
  IndexStatus,
  ResolutionView,
} from '@/background/imports/types';
import { analysisFingerprint } from '@/context/dependencyContext/fingerprint';
import type { ContextLimits } from '@/context/dependencyContext/limits';
import {
  describeOmissions,
  type AnalysisScope,
  type ContextCandidate,
  type ContextSelection,
  type IndexReason,
  type OmissionReason,
  type Omissions,
} from '@/context/dependencyContext/types';
import { CONTEXT_VERSION } from '@/context/dependencyContext/version';

/** What context selection needs from card 19's index; `WorkspaceIndex` satisfies it. */
export interface ImportSource {
  entryOf(uri: string): IndexEntry | undefined;
  resolutionOf(uri: string): ResolutionView | undefined;
  status(): IndexStatus;
}

/** What one selection found, for its metadata-only log line (research R11). */
export interface SelectionReport {
  readonly selected: number;
  readonly omitted: Omissions;
  /** The index hasn't yet indexed the content being analysed. */
  readonly indexBehind: boolean;
  readonly indexIncomplete: boolean;
}

export interface SelectionOutcome {
  /** `undefined`: the analysis takes the single-file path. */
  readonly selection: ContextSelection | undefined;
  /** `undefined` only under current-file scope, where nothing is selected or logged. */
  readonly report: SelectionReport | undefined;
}

const NONE: SelectionOutcome = Object.freeze({
  selection: undefined,
  report: undefined,
});

function count(
  counts: Partial<Record<OmissionReason, number>>,
  reason: OmissionReason,
): void {
  counts[reason] = (counts[reason] ?? 0) + 1;
}

/**
 * Card 20 (research R1, R3): A's one-hop dependencies, chosen from the index's metadata only,
 * so the scheduler can decide at its synchronous cache decision. Never reads, parses, waits or
 * searches: resolutions come from the index, and a dependency's own imports are never looked at.
 */
export function selectDependencies(
  target: { readonly fileUri: string; readonly contentHash: string },
  scope: AnalysisScope,
  index: ImportSource,
  limits: ContextLimits,
  contextVersion: string = CONTEXT_VERSION,
): SelectionOutcome {
  if (scope !== 'oneHopImports') {
    return NONE;
  }
  const indexIncomplete = !index.status().complete;
  const entry = index.entryOf(target.fileUri);
  const view = index.resolutionOf(target.fileUri);
  if (
    entry === undefined ||
    view === undefined ||
    entry.contentHash !== target.contentHash
  ) {
    return {
      selection: undefined,
      report: { selected: 0, omitted: {}, indexBehind: true, indexIncomplete },
    };
  }

  const omitted: Partial<Record<OmissionReason, number>> = {};
  const candidates: ContextCandidate[] = [];
  const seen = new Set<string>();
  for (const resolution of view.resolutions) {
    if (resolution.outcome !== 'resolved' || resolution.target === null) {
      // Assigning card 19's reason to this card's list fails to compile if card 19 adds one.
      const reason: IndexReason =
        resolution.outcome === 'resolved' ? 'unresolved' : resolution.outcome;
      count(omitted, reason);
      continue;
    }
    if (seen.has(resolution.target)) {
      continue;
    }
    seen.add(resolution.target);
    const dependency = index.entryOf(resolution.target);
    if (dependency === undefined) {
      count(omitted, 'unavailable');
      continue;
    }
    if (candidates.length >= limits.maxFiles) {
      count(omitted, 'file-limit');
      continue;
    }
    candidates.push({
      uri: dependency.uri,
      contentHash: dependency.contentHash,
      workspaceId: dependency.workspaceId,
      firstImportLine: resolution.line,
    });
  }

  const report: SelectionReport = {
    selected: candidates.length,
    omitted,
    indexBehind: false,
    indexIncomplete,
  };
  if (candidates.length === 0) {
    return { selection: undefined, report };
  }
  return {
    selection: {
      candidates,
      omitted,
      indexIncomplete,
      scope: 'oneHopImports',
      // Card 21: computed here, once per decision, and carried with the work it starts.
      fingerprint: analysisFingerprint(
        target.contentHash,
        { candidates, omitted, indexIncomplete },
        contextVersion,
      ),
    },
    report,
  };
}

/** `context <uri>: selected=<n>[ omitted <reason>=<n> …][ index behind| index incomplete]`. */
export function describeSelection(
  fileUri: string,
  report: SelectionReport,
): string {
  const omissions = describeOmissions(report.omitted);
  const state = report.indexBehind
    ? ' index behind'
    : report.indexIncomplete
      ? ' index incomplete'
      : '';
  return `context ${fileUri}: selected=${report.selected}${omissions === '' ? '' : ` omitted ${omissions}`}${state}`;
}
