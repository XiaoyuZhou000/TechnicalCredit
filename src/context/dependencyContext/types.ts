/**
 * Card 20 (MFTC-20): bounded one-hop dependency context. Plain, frozen, vscode-free data that
 * lives for one analysis; nothing here holds a dependency's text (constitution XII).
 */

/** What the Background Agent analyses: the current file, or it with one hop of imports. */
export type AnalysisScope = 'currentFile' | 'oneHopImports';

/** Whether the scope also applies to the manual "Analyse for TC" command. */
export type MftcApplicability = 'backgroundOnly' | 'backgroundAndManual';

export interface ProfileSettings {
  readonly scope: AnalysisScope;
  readonly applicability: MftcApplicability;
}

/** Why a dependency the index resolved was still left out of the context. */
export type ContextReason =
  | 'file-limit'
  | 'budget'
  | 'unavailable'
  | 'syntax-errors'
  | 'changed';

/**
 * Card 19's reason kinds (`REASON_KINDS` in `@/background/imports/types`), repeated here so the
 * manual command's import graph stays out of `src/background/` (card 18, E2E-41). A test pins
 * the two lists together, and the selector's compile fails if card 19 adds a kind.
 */
export const INDEX_REASONS = [
  'wildcard',
  'static',
  'external',
  'unresolved',
  'ambiguous',
  'self',
] as const;

export type IndexReason = (typeof INDEX_REASONS)[number];

export type OmissionReason = IndexReason | ContextReason;

/** The order omissions are reported in, in logs and in the prompt. */
export const OMISSION_ORDER: readonly OmissionReason[] = [
  ...INDEX_REASONS,
  'file-limit',
  'budget',
  'unavailable',
  'syntax-errors',
  'changed',
];

/** Counts by reason; a reason is present only with a count above zero. */
export type Omissions = Readonly<Partial<Record<OmissionReason, number>>>;

/** One resolved dependency the selector chose. */
export interface ContextCandidate {
  readonly uri: string;
  /** The index's content hash when selected; the summary must be of exactly this text. */
  readonly contentHash: string;
  readonly workspaceId: string;
  /** Zero-based line of A's first import that resolved to `uri`. */
  readonly firstImportLine: number;
}

/** What the detector input carries: decided once per analysis, at its last cache decision. */
export interface ContextSelection {
  /** 1–`maxFiles` items, ordered by `firstImportLine`; never empty. */
  readonly candidates: readonly ContextCandidate[];
  readonly omitted: Omissions;
  /** The index hadn't finished its scan, so `external` and `unresolved` may not be final. */
  readonly indexIncomplete: boolean;
  readonly scope: 'oneHopImports';
}

/** One dependency, as structure only. */
export interface DependencySummary {
  readonly uri: string;
  readonly contentHash: string;
  /** Relative to its workspace folder, `/`-separated. */
  readonly path: string;
  readonly lines: readonly string[];
  /** Lines cut to fit the per-summary limit; 0 when the summary is whole. */
  readonly droppedMembers: number;
}

/** What one analysis sends with every construct of A. */
export interface DependencyContext {
  /** At least one, in candidate order. */
  readonly summaries: readonly DependencySummary[];
  readonly omitted: Omissions;
  /** Something was left out or cut short, or the index was incomplete. */
  readonly partial: boolean;
  /** Total size of the summaries, in characters. */
  readonly chars: number;
}

/** What a result records about the context it carried; what MFTC-21 will fingerprint. */
export interface ContextIdentity {
  readonly scope: 'oneHopImports';
  readonly summarised: readonly {
    readonly uri: string;
    readonly contentHash: string;
  }[];
  readonly omitted: Omissions;
}

/** `reason=count` pairs in `OMISSION_ORDER`, space-separated; empty when nothing was omitted. */
export function describeOmissions(omitted: Omissions): string {
  return OMISSION_ORDER.flatMap((reason) => {
    const count = omitted[reason];
    return count !== undefined && count > 0 ? [`${reason}=${count}`] : [];
  }).join(' ');
}

export function hasOmissions(omitted: Omissions): boolean {
  return describeOmissions(omitted) !== '';
}
