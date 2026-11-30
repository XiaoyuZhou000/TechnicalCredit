import * as vscode from 'vscode';

import {
  lineAfterRemoving,
  PendingPreviews,
  type LineRange,
  type PendingChange,
  type PendingItem,
  type PendingResolution,
} from '@/comment/pendingPreviews';

/**
 * Tracks in-flight TC annotation previews and surfaces Accept / Dismiss CodeLenses
 * above each one. Previewed comments are real inserted text marked as pending via a
 * dimmed decoration: Accept keeps the text and clears styling, Dismiss deletes the lines.
 * Card 17: which lines belong to which preview is decided by the vscode-free `PendingPreviews`
 * model; this class only edits the document and draws the result.
 */
export class PendingAnnotation
  implements vscode.CodeLensProvider, vscode.Disposable
{
  private readonly previews = new PendingPreviews();
  private readonly decoration: vscode.TextEditorDecorationType;
  private readonly changed = new vscode.EventEmitter<void>();

  readonly onDidChangeCodeLenses = this.changed.event;

  constructor() {
    this.decoration = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      fontStyle: 'italic',
      color: new vscode.ThemeColor('editorGhostText.foreground'),
      backgroundColor: new vscode.ThemeColor(
        'diffEditor.insertedTextBackground',
      ),
    });
  }

  /** Card 17: a preview was accepted or dismissed. Returns the unsubscribe. */
  onDidResolve(listener: (resolution: PendingResolution) => void): () => void {
    return this.previews.onResolved(listener);
  }

  /** Card 17: a file's number of pending previews changed. Returns the unsubscribe. */
  onDidChangePending(listener: (change: PendingChange) => void): () => void {
    return this.previews.onPending(listener);
  }

  /**
   * Inserts all comment texts above the given line in a single edit, stacking them
   * in order. Each annotation gets its own Accept / Dismiss CodeLens. Returns their ids.
   * Card 17: replaces only this file's earlier previews; other files' previews stay.
   */
  async previewAll(
    editor: vscode.TextEditor,
    texts: string[],
    insertLine: number,
  ): Promise<readonly string[]> {
    const uri = editor.document.uri.toString();
    const replaced = this.previews.dismissFile(uri, 'replaced');
    await this.deleteLines(replaced);
    const line = lineAfterRemoving(replaced, insertLine);

    await editor.edit((builder) => {
      builder.insert(
        new vscode.Position(line, 0),
        texts.map((t) => `${t}\n`).join(''),
      );
    });

    const ranges: LineRange[] = [];
    let start = line;
    for (const text of texts) {
      const count = text.split('\n').length;
      ranges.push({ start, end: start + count - 1 });
      start += count;
    }
    const ids = this.previews.add(uri, ranges);

    this.refreshDecorations();
    this.changed.fire();
    return ids;
  }

  /** ACCEPT: Keeps the annotation text, removes the pending styling. */
  accept(id: string): void {
    if (this.previews.accept(id) === undefined) {
      return;
    }
    this.refreshDecorations();
    this.changed.fire();
  }

  /** DISMISS: Deletes the annotation text; later items in the same file move up. */
  async dismiss(id: string): Promise<void> {
    const dismissed = this.previews.dismiss(id);
    if (dismissed === undefined) {
      return;
    }
    await this.deleteLines([dismissed.item]);
    this.refreshDecorations();
    this.changed.fire();
  }

  /** Discards all pending annotations, in every file. */
  async dismissAll(): Promise<void> {
    const all = this.previews.all();
    if (all.length === 0) {
      return;
    }
    for (const uri of new Set(all.map((item) => item.uri))) {
      this.previews.dismissFile(uri);
    }
    await this.deleteLines(all);
    this.refreshDecorations();
    this.changed.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    return this.previews.itemsFor(document.uri.toString()).flatMap((item) => {
      const anchor = new vscode.Range(item.start, 0, item.start, 0);
      return [
        new vscode.CodeLens(anchor, {
          title: '$(check) Accept',
          command: 'technicalcredit.acceptTCComment',
          arguments: [item.id],
        }),
        new vscode.CodeLens(anchor, {
          title: '$(x) Dismiss',
          command: 'technicalcredit.dismissTCComment',
          arguments: [item.id],
        }),
      ];
    });
  }

  dispose(): void {
    this.decoration.dispose();
    this.changed.dispose();
  }

  /** Deletes each item's whole lines, bottom first so earlier positions stay valid. */
  private async deleteLines(items: readonly PendingItem[]): Promise<void> {
    if (items.length === 0) {
      return;
    }
    const edit = new vscode.WorkspaceEdit();
    for (const item of [...items].sort((a, b) => b.start - a.start)) {
      edit.delete(
        vscode.Uri.parse(item.uri),
        new vscode.Range(item.start, 0, item.end + 1, 0),
      );
    }
    await vscode.workspace.applyEdit(edit);
  }

  private refreshDecorations(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations(
        this.decoration,
        this.previews
          .itemsFor(editor.document.uri.toString())
          .map((item) => new vscode.Range(item.start, 0, item.end, 0)),
      );
    }
  }
}
