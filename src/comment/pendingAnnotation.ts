import * as vscode from 'vscode';

import {
  lineAfterRemoving,
  PendingPreviews,
  previewIntact,
  type PendingChange,
  type PendingItem,
  type PendingResolution,
  type PreviewRange,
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
  private readonly listeners: vscode.Disposable[];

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
    // Card 17 (PR #22 review): previews follow the document's own edits. An edit above one moves
    // it, an edit touching it (an Undo, say) invalidates it, and a close drops the file's.
    this.listeners = [
      vscode.workspace.onDidChangeTextDocument((event) => this.track(event)),
      vscode.workspace.onDidCloseTextDocument((document) =>
        this.closed(document.uri.toString()),
      ),
      // VS Code drops an editor's decorations when its tab is hidden; without this, a preview
      // still pending reads as accepted code after a tab switch.
      vscode.window.onDidChangeVisibleTextEditors(() =>
        this.refreshDecorations(),
      ),
    ];
  }

  /** Card 17: a preview was resolved (see `PendingOutcome`). Returns the unsubscribe. */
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
   * Card 17: replaces only this file's earlier previews; other files' previews stay. The file
   * stays held for labeling from the first deletion to the last registration, even if an edit
   * fails (PR #22 review), so no analysis sees the preview half-replaced.
   */
  async previewAll(
    editor: vscode.TextEditor,
    texts: string[],
    insertLine: number,
  ): Promise<readonly string[]> {
    const uri = editor.document.uri.toString();
    this.previews.beginReplace(uri);
    try {
      this.verify(editor.document);
      const replaced = this.previews.dismissFile(uri, 'replaced');
      const deleted = await this.deleteLines(replaced);
      const line = lineAfterRemoving(deleted, insertLine);

      const inserted = await editor.edit((builder) => {
        builder.insert(
          new vscode.Position(line, 0),
          texts.map((t) => `${t}\n`).join(''),
        );
      });
      if (!inserted) {
        return [];
      }

      const ranges: PreviewRange[] = [];
      let start = line;
      for (const text of texts) {
        const lines = text.split('\n');
        ranges.push({ start, end: start + lines.length - 1, lines });
        start += lines.length;
      }
      const ids = this.previews.add(uri, ranges);
      // The final guard: anything not exactly where it was inserted is dropped.
      this.verify(editor.document);
      return ids;
    } finally {
      this.previews.endReplace(uri);
      this.refreshDecorations();
      this.changed.fire();
    }
  }

  /** ACCEPT: Keeps the annotation text, removes the pending styling. */
  accept(id: string): void {
    this.verifyItem(id);
    if (this.previews.accept(id) === undefined) {
      return;
    }
    this.refreshDecorations();
    this.changed.fire();
  }

  /**
   * DISMISS: Deletes the annotation text; later items in the same file move up as that deletion
   * is reported. Card 17: only
   * if the preview's own text is still exactly there.
   */
  async dismiss(id: string): Promise<void> {
    this.verifyItem(id);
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
    for (const document of vscode.workspace.textDocuments) {
      this.verify(document);
    }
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
    for (const listener of this.listeners) {
      listener.dispose();
    }
    this.decoration.dispose();
    this.changed.dispose();
  }

  private track(event: vscode.TextDocumentChangeEvent): void {
    const uri = event.document.uri.toString();
    if (this.previews.itemsFor(uri).length === 0) {
      return;
    }
    const changes = event.contentChanges.map((change) => ({
      startLine: change.range.start.line,
      startCharacter: change.range.start.character,
      endLine: change.range.end.line,
      endCharacter: change.range.end.character,
      text: change.text,
    }));
    if (this.previews.applyChanges(uri, changes).changed) {
      this.refreshDecorations();
      this.changed.fire();
    }
  }

  /** The final guard: drops the file's previews whose text isn't exactly at their lines. */
  private verify(document: vscode.TextDocument): void {
    const uri = document.uri.toString();
    if (this.previews.itemsFor(uri).length === 0) {
      return;
    }
    if (this.previews.verify(uri, linesOf(document)).changed) {
      this.refreshDecorations();
      this.changed.fire();
    }
  }

  private verifyItem(id: string): void {
    const item = this.previews.all().find((i) => i.id === id);
    const document =
      item === undefined ? undefined : this.openDocument(item.uri);
    if (document !== undefined) {
      this.verify(document);
    }
  }

  /** Unsaved preview text is gone with its document; a saved one is the engineer's now. */
  private closed(uri: string): void {
    if (this.previews.dismissFile(uri, 'invalidated').length > 0) {
      this.refreshDecorations();
      this.changed.fire();
    }
  }

  private openDocument(uri: string): vscode.TextDocument | undefined {
    return vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri);
  }

  /**
   * Deletes each item's whole lines, bottom first so earlier positions stay valid. Card 17:
   * only items whose recorded text is exactly on their lines in an open document; returns them.
   */
  private async deleteLines(
    items: readonly PendingItem[],
  ): Promise<readonly PendingItem[]> {
    const intact = items.filter((item) => {
      const document = this.openDocument(item.uri);
      return document !== undefined && previewIntact(linesOf(document), item);
    });
    if (intact.length === 0) {
      return intact;
    }
    const edit = new vscode.WorkspaceEdit();
    for (const item of [...intact].sort((a, b) => b.start - a.start)) {
      edit.delete(
        vscode.Uri.parse(item.uri),
        new vscode.Range(item.start, 0, item.end + 1, 0),
      );
    }
    await vscode.workspace.applyEdit(edit);
    return intact;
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

function linesOf(document: vscode.TextDocument): string[] {
  return Array.from(
    { length: document.lineCount },
    (_, i) => document.lineAt(i).text,
  );
}
