/**
 * Card 20 (MFTC-20): bounded one-hop dependency context. Plain, frozen, vscode-free data that
 * lives for one analysis; nothing here holds a dependency's text (constitution XII).
 */

import type { AnalysisMode } from '@/comment/analysisMode';

/** What the Background Agent analyses: the current file, or it with one hop of imports. */
export type AnalysisScope = 'currentFile' | 'oneHopImports';

/** Whether the scope also applies to the manual "Analyse for TC" command. */
export type MftcApplicability = 'backgroundOnly' | 'backgroundAndManual';

/**
 * Card 25: what the manual command sends, and the mode its comments record. `dependencies` is
 * exactly what was sent before card 25, so the detector input is unchanged. Here rather than in
 * `manual.ts`, so the command's imports stay clear of the index (E2E-41).
 */
export interface ManualContext {
  readonly dependencies?: DependencyContext;
  readonly mode: AnalysisMode;
}

export interface ProfileSettings {
  readonly scope: AnalysisScope;
  readonly applicability: MftcApplicability;
}

/** Why a dependency the index resolved was still left out of the context. */
export type ContextReason =
  | 'file-limit'
  | 'budget'
  | 'unavailable'
  | 'syntax-errors';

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
  /** Card 21: the analysis fingerprint this selection's result is filed under. */
  readonly fingerprint: string;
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
  /** In candidate order; may be empty, which the prompt treats as no context. */
  readonly summaries: readonly DependencySummary[];
  readonly omitted: Omissions;
  /** Something was left out or cut short, or the index was incomplete. */
  readonly partial: boolean;
  /** Total size of the summaries, in characters. */
  readonly chars: number;
  /** Card 21: summaries whose text no longer had the hash selected (the result is stale). */
  readonly changed: number;
  /** Card 21: dependencies that couldn't be read, so left out as `unavailable`. */
  readonly unreadable: number;
  /** Card 21: every candidate with the hash of the text read, or `null` when unreadable. */
  readonly read: readonly {
    readonly uri: string;
    readonly contentHash: string | null;
  }[];
}

/** What a result records about the context it carried. */
export interface ContextIdentity {
  readonly scope: 'oneHopImports';
  readonly summarised: readonly {
    readonly uri: string;
    readonly contentHash: string;
  }[];
  readonly omitted: Omissions;
  /**
   * Card 21: every candidate, in candidate order, with the hash of the text actually read, or
   * `null` when it couldn't be read. A stale result is stored under the fingerprint of these.
   */
  readonly read: readonly {
    readonly uri: string;
    readonly contentHash: string | null;
  }[];
  readonly changed: number;
  readonly unreadable: number;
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
