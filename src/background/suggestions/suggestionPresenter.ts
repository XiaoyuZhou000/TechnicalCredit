import type { DetectorFinding } from '@/background/detector/detector';
import type { SuggestionStore } from '@/background/suggestions/suggestionStore';
import { formatTCComment } from '@/comment/formatComment';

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
    const texts = suggestion.findings.map((finding) =>
      formatTCComment(finding.result, indent),
    );
    const ids = await sink.previewAll(texts, line);
    ids.forEach((id, i) => {
      const finding = suggestion.findings[i];
      if (finding !== undefined) {
        this.previewed.set(id, { fileUri: target.fileUri, line, finding });
      }
    });
    return 'previewed';
  }

  /** The finding a preview stands for, once it is accepted or dismissed; forgets it. */
  takeResolved(id: string): PreviewedFinding | undefined {
    const previewed = this.previewed.get(id);
    this.previewed.delete(id);
    return previewed;
  }
}
