/**
 * Card 25 (constitution XV): which analysis produced a result. Fixed once, from what the analysis
 * used, and carried with the result; never read back from the scope or applicability setting.
 */
export type AnalysisMode =
  | 'multi-file'
  | 'single-file'
  | 'single-file-no-imports';

const LABELS: Readonly<Record<AnalysisMode, string>> = {
  'multi-file': 'multi-file',
  'single-file': 'single-file',
  // Says why it is single-file, so a user who chose multi-file doesn't read it as ignored.
  'single-file-no-imports': 'single-file (no usable imports)',
};

export interface ModeInputs {
  /** The analysis carried a one-hop selection. */
  readonly selected: boolean;
  /**
   * How many imported files were summarised into the prompt. Absent when nothing recorded it:
   * the mock reads nothing, and cache entries from before card 25 have no count. A selection
   * always has at least one candidate, so absent with a selection reads as multi-file.
   */
  readonly summarised?: number;
  /** One-hop context applied to this analysis at its decision. */
  readonly requested: boolean;
}

export function modeOfResult({
  selected,
  summarised,
  requested,
}: ModeInputs): AnalysisMode {
  if (selected) {
    return summarised === undefined || summarised > 0
      ? 'multi-file'
      : 'single-file-no-imports';
  }
  return requested ? 'single-file-no-imports' : 'single-file';
}

/** The value of the `mode: '…'` field in an inserted comment. */
export function markerLabel(mode: AnalysisMode): string {
  return LABELS[mode];
}

/** The text after ` · ` in a background hint title. */
export function hintLabel(mode: AnalysisMode): string {
  return LABELS[mode];
}
