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
 * from its selection, never from a parse with syntax errors, and within the per-summary and
 * total limits. Card 21 (clarification Q5): a dependency whose text no longer has the selected
 * hash is summarised from the text actually read, under that text's hash, and counted in
 * `changed`, which makes the result stale; one that can't be read is left out as `unavailable`
 * and counted in `unreadable`. Never throws, and an abort resolves `undefined`. Otherwise it
 * always returns a context, which may have no summaries; callers treat that as no context in
 * the prompt (FR-018) while still recording what was read.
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
  const read: { uri: string; contentHash: string | null }[] = [];
  let chars = 0;
  let changed = 0;
  let unreadable = 0;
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
      read.push({ uri: candidate.uri, contentHash: null });
      unreadable++;
      omit('unavailable');
      continue;
    }
    const contentHash = deps.hash(text);
    read.push({ uri: candidate.uri, contentHash });
    if (contentHash !== candidate.contentHash) {
      changed++;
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
      contentHash,
      path: relativePath(candidate.uri, candidate.workspaceId),
      lines: rendered.lines,
      droppedMembers: rendered.droppedMembers,
    });
  }

  const omissions = describeOmissions(omitted);
  deps.log(
    `context ${fileUri}: built ${summaries.length} summaries, ${chars} chars${omissions === '' ? '' : `, omitted ${omissions}`}${changed > 0 ? `, changed=${changed}` : ''}`,
  );
  return {
    summaries,
    omitted,
    partial:
      hasOmissions(omitted) ||
      selection.indexIncomplete ||
      summaries.some((s) => s.droppedMembers > 0),
    chars,
    changed,
    unreadable,
    read,
  };
}

/** The context as the prompt carries it: none at all when nothing was summarised (FR-018). */
export function promptContext(
  context: DependencyContext | undefined,
): DependencyContext | undefined {
  return context !== undefined && context.summaries.length > 0
    ? context
    : undefined;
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
    read: context.read,
    changed: context.changed,
    unreadable: context.unreadable,
  };
}
