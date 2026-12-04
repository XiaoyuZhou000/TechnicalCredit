import * as vscode from 'vscode';

import {
  hintTitle,
  type SuggestionPresenter,
} from '@/background/suggestions/suggestionPresenter';
import type { SuggestionStore } from '@/background/suggestions/suggestionStore';
import { DocumentHashes } from '@/comment/documentHashes';
import type { PendingAnnotation } from '@/comment/pendingAnnotation';

/** Runs when a background hint is clicked; hidden from the command palette. */
export const PREVIEW_SUGGESTION_COMMAND =
  'technicalcredit.previewBackgroundSuggestion';

export interface SuggestionLensOptions {
  readonly store: SuggestionStore;
  readonly detectorVersion: () => string;
  readonly hash: (text: string) => string;
}

/**
 * Card 17: draws one passive "TC suggestion available" hint per type with current findings. It
 * asks the vscode-free store on every refresh, which VS Code makes after each edit, so a hint for
 * changed content disappears at once. Drawing never edits the document. See ARCHITECTURE.md,
 * "Background suggestions (card 17)".
 */
export class SuggestionLens
  implements vscode.CodeLensProvider, vscode.Disposable
{
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly hashes: DocumentHashes;
  private readonly stopListening: () => void;
  private readonly forgetClosed: vscode.Disposable;

  readonly onDidChangeCodeLenses = this.changed.event;

  constructor(private readonly options: SuggestionLensOptions) {
    this.hashes = new DocumentHashes(options.hash);
    this.stopListening = options.store.onChange(() => this.refresh());
    this.forgetClosed = vscode.workspace.onDidCloseTextDocument((document) =>
      this.hashes.forget(document.uri.toString()),
    );
  }

  /** Something the hints depend on changed (a delivery, a version switch, a preview). */
  refresh(): void {
    this.changed.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (document.languageId !== 'java') {
      return [];
    }
    const uri = document.uri.toString();
    return this.options.store
      .suggestionsFor({
        fileUri: uri,
        contentHash: this.hashes.hashOf(uri, document.version, () =>
          document.getText(),
        ),
        detectorVersion: this.options.detectorVersion(),
        lineCount: document.lineCount,
      })
      .map(
        (suggestion) =>
          new vscode.CodeLens(
            new vscode.Range(suggestion.line, 0, suggestion.line, 0),
            {
              title: hintTitle(
                suggestion.mock,
                suggestion.mode,
                suggestion.unreadableDependencies,
              ),
              command: PREVIEW_SUGGESTION_COMMAND,
              arguments: [uri, suggestion.line],
            },
          ),
      );
  }

  dispose(): void {
    this.stopListening();
    this.forgetClosed.dispose();
    this.changed.dispose();
    this.hashes.clear();
  }
}

/**
 * Card 17: the hint's click. The presenter checks again that the suggestion is current; if it
 * is, the comments are previewed through the existing labeling controller, with Accept and
 * Dismiss as for the manual command. If not, nothing happens and the hint clears on refresh.
 */
export function registerPreviewSuggestionCommand(
  presenter: SuggestionPresenter,
  annotations: Pick<PendingAnnotation, 'previewAll'>,
  lens: SuggestionLens,
): vscode.Disposable {
  return vscode.commands.registerCommand(
    PREVIEW_SUGGESTION_COMMAND,
    async (fileUri: string, line: number) => {
      const editor = vscode.window.visibleTextEditors.find(
        (e) => e.document.uri.toString() === fileUri,
      );
      if (editor === undefined) {
        return;
      }
      const { document } = editor;
      const outcome = await presenter.preview(
        {
          fileUri,
          text: document.getText(),
          lineCount: document.lineCount,
          lineText: (n) =>
            n < document.lineCount ? document.lineAt(n).text : '',
        },
        line,
        {
          previewAll: (texts, at) => annotations.previewAll(editor, texts, at),
        },
      );
      if (outcome === 'stale') {
        lens.refresh();
      }
    },
  );
}
