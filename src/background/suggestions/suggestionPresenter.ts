import type { DetectorFinding } from '@/background/detector/detector';
import type { SuggestionStore } from '@/background/suggestions/suggestionStore';
import type { TypeIdentity } from '@/background/suggestions/typeKeys';
import { type AnalysisMode, hintLabel } from '@/comment/analysisMode';
import {
  formatTCComment,
  MOCK_SUGGESTION_COMMENT,
} from '@/comment/formatComment';
import type { PendingOutcome } from '@/comment/pendingPreviews';

/**
 * A hint's title; a mock one says plainly that it isn't real Technical Credit advice. Card 25: it
 * always names the mode of the analysis behind it, so the engineer sees it before previewing.
 */
export function hintTitle(
  mock: boolean,
  mode: AnalysisMode,
  unreadableDependencies = 0,
): string {
  const title = `${
    mock
      ? '$(beaker) Mock suggestion (not real TC advice)'
      : '$(lightbulb) TC suggestion available'
  } · ${hintLabel(mode)}`;
  // Card 21 (FR-025): a count only, so the hint stays metadata-only, as the logs do.
  return unreadableDependencies > 0
    ? `${title} · context incomplete: ${unreadableDependencies} imported ${unreadableDependencies === 1 ? 'file' : 'files'} couldn't be read`
    : title;
}

/** The open document, as the editor sees it when the engineer clicks a hint. */
export interface PreviewTarget {
  readonly fileUri: string;
  readonly text: string;
  readonly lineCount: number;
  lineText(line: number): string;
}

/** The labeling UI's preview, bound to that document's editor. Returns one id per text. */
export interface PreviewSink {
  previewAll(texts: string[], line: number): Promise<readonly string[]>;
}

/** What a previewed comment stands for, so Accept or Dismiss can mark it handled. */
export interface PreviewedFinding {
  readonly fileUri: string;
  readonly line: number;
  readonly finding: DetectorFinding;
  /** Its type's identity when it was previewed; absent if none was known. */
  readonly typeIdentity?: TypeIdentity;
}

export interface SuggestionPresenterOptions {
  readonly store: SuggestionStore;
  /** The background detector's version now. */
  readonly detectorVersion: () => string;
  /** SHA-256 of a text, as the scheduler hashes content. */
  readonly hash: (text: string) => string;
}

/**
 * Card 17: what a click on a hint does, without the editor. It checks again that the suggestion
 * is for the document's current content and detector version (constitution IX: "current
 * twice"); only then does it format each finding as the manual command does and ask the labeling
 * UI to preview them. It never edits on its own. See ARCHITECTURE.md, "Background suggestions
 * (card 17)".
 */
export class SuggestionPresenter {
  private readonly store: SuggestionStore;
  private readonly detectorVersion: () => string;
  private readonly hash: (text: string) => string;
  private readonly previewed = new Map<string, PreviewedFinding>();

  constructor(options: SuggestionPresenterOptions) {
    this.store = options.store;
    this.detectorVersion = options.detectorVersion;
    this.hash = options.hash;
  }

  async preview(
    target: PreviewTarget,
    line: number,
    sink: PreviewSink,
  ): Promise<'previewed' | 'stale'> {
    const suggestion = this.store.forPreview({
      fileUri: target.fileUri,
      contentHash: this.hash(target.text),
      detectorVersion: this.detectorVersion(),
      lineCount: target.lineCount,
      line,
    });
    if (suggestion === undefined) {
      return 'stale';
    }
    const indent = /^\s*/.exec(target.lineText(line))?.[0] ?? '';
    // A mock comment's first line marks it, and Dismiss removes that line with the rest.
    const texts = suggestion.findings.map((finding) => {
      const comment = formatTCComment(finding.result, indent, suggestion.mode);
      return suggestion.mock
        ? `${indent}${MOCK_SUGGESTION_COMMENT}\n${comment}`
        : comment;
    });
    const ids = await sink.previewAll(texts, line);
    ids.forEach((id, i) => {
      const finding = suggestion.findings[i];
      if (finding !== undefined) {
        this.previewed.set(id, {
          fileUri: target.fileUri,
          line,
          finding,
          ...(suggestion.typeIdentity !== undefined && {
            typeIdentity: suggestion.typeIdentity,
          }),
        });
      }
    });
    return 'previewed';
  }

  /** The finding a preview stands for, once it is resolved; forgets it. */
  takeResolved(id: string): PreviewedFinding | undefined {
    const previewed = this.previewed.get(id);
    this.previewed.delete(id);
    return previewed;
  }

  /**
   * A preview was resolved. Only the engineer's Accept or Dismiss marks its finding handled in
   * the store; a preview replaced by a new one, or invalidated (undone, edited away, or closed
   * with its document), is just forgotten.
   */
  resolved(id: string, outcome: PendingOutcome): void {
    const previewed = this.takeResolved(id);
    if (
      previewed?.typeIdentity === undefined ||
      (outcome !== 'accepted' && outcome !== 'dismissed')
    ) {
      return;
    }
    this.store.markHandled(
      previewed.fileUri,
      previewed.typeIdentity,
      previewed.finding.result.category,
    );
  }
}
