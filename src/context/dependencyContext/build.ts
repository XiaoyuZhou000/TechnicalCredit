import type { ContextLimits } from '@/context/dependencyContext/limits';
import {
  relativePath,
  renderSummary,
  sizeOf,
} from '@/context/dependencyContext/render';
import {
  describeOmissions,
  hasOmissions,
  type ContextIdentity,
  type ContextReason,
  type ContextSelection,
  type DependencyContext,
  type DependencySummary,
  type OmissionReason,
} from '@/context/dependencyContext/types';
import type { SummaryResult } from '@/context/javaParser';

export interface BuildDeps {
  /** An open file's latest text, else the disk's; `undefined` when it can't be read. */
  readonly readText: (uri: string) => Promise<string | undefined>;
  /** SHA-256 hex, as the index hashes. */
  readonly hash: (text: string) => string;
  readonly summarise: (source: string) => Promise<SummaryResult>;
  readonly limits: ContextLimits;
  /** Receives the builder's one metadata-only line. */
  readonly log: (line: string) => void;
}

/**
 * Card 20 (research R2): the context one analysis sends with every construct of A, built once
 * from its selection. A summary is made only from the exact text the selection names (otherwise
 * `changed`), never from a parse with syntax errors, and within the per-summary and total
 * limits. Never throws; an abort resolves `undefined`, and so does a selection whose every
 * dependency was left out, which leaves the prompt the single-file prompt (FR-018).
 */
export async function buildDependencyContext(
  fileUri: string,
  selection: ContextSelection,
  deps: BuildDeps,
  signal: AbortSignal,
): Promise<DependencyContext | undefined> {
  const omitted: Partial<Record<OmissionReason, number>> = {
    ...selection.omitted,
  };
  const omit = (reason: ContextReason): void => {
    omitted[reason] = (omitted[reason] ?? 0) + 1;
  };
  const summaries: DependencySummary[] = [];
  let chars = 0;
  for (const candidate of selection.candidates) {
    if (signal.aborted) {
      return undefined;
    }
    let text: string | undefined;
    try {
      text = await deps.readText(candidate.uri);
    } catch {
      text = undefined;
    }
    if (signal.aborted) {
      return undefined;
    }
    if (text === undefined) {
      omit('unavailable');
      continue;
    }
    if (deps.hash(text) !== candidate.contentHash) {
      omit('changed');
      continue;
    }
    const summary = await deps.summarise(text);
    if (signal.aborted) {
      return undefined;
    }
    if (!summary.ok || summary.hasSyntaxErrors) {
      omit('syntax-errors');
      continue;
    }
    const rendered = renderSummary(summary.lines, deps.limits.maxSummaryChars);
    const size = sizeOf(rendered.lines);
    if (chars + size > deps.limits.maxTotalChars) {
      omit('budget');
      continue;
    }
    chars += size;
    summaries.push({
      uri: candidate.uri,
      contentHash: candidate.contentHash,
      path: relativePath(candidate.uri, candidate.workspaceId),
      lines: rendered.lines,
      droppedMembers: rendered.droppedMembers,
    });
  }

  const omissions = describeOmissions(omitted);
  deps.log(
    `context ${fileUri}: built ${summaries.length} summaries, ${chars} chars${omissions === '' ? '' : `, omitted ${omissions}`}`,
  );
  if (summaries.length === 0) {
    return undefined;
  }
  return {
    summaries,
    omitted,
    partial:
      hasOmissions(omitted) ||
      selection.indexIncomplete ||
      summaries.some((s) => s.droppedMembers > 0),
    chars,
  };
}

/** What a result records about the context it carried (`DetectorOutput.context`). */
export function identityOf(context: DependencyContext): ContextIdentity {
  return {
    scope: 'oneHopImports',
    summarised: context.summaries.map((s) => ({
      uri: s.uri,
      contentHash: s.contentHash,
    })),
    omitted: context.omitted,
  };
}
