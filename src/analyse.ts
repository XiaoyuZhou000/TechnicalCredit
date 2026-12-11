import * as vscode from 'vscode';

import { buildContext } from '@/context/buildContext';
import type { ManualContext } from '@/context/dependencyContext/types';
import { findAdrs } from '@/context/findAdrs';
import { formatTCComment } from '@/comment/formatComment';
import {
  detectTechnicalCredit,
  type ClaudeClient,
} from '@/detection/detectTechnicalCredit';

/**
 * Analyses the construct at the cursor for Technical Credit and previews an annotation for each
 * finding. Detection itself is the shared service; this adapter owns the editor, progress,
 * messages and preview. It deliberately bypasses the background cache and scheduler.
 */
/** What the manual command needs from the labeling UI; what the preview returns is unused. */
export interface PreviewController {
  previewAll(
    editor: vscode.TextEditor,
    texts: string[],
    insertLine: number,
  ): Promise<unknown>;
}

/**
 * Card 20: the one-hop context for a file's text, absent for the unchanged single-file input.
 * Reads nothing unless the user applied one-hop scope to manual analysis too. Card 25: also the
 * mode the inserted comments record.
 */
export type ManualDependencies = (
  fileUri: string,
  content: string,
) => Promise<ManualContext>;

export async function analyseForTC(
  controller: PreviewController,
  client: ClaudeClient,
  dependenciesFor?: ManualDependencies,
) {
  // Check for active editor
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showErrorMessage('Analyse for TC: no active editor.');
    return;
  }

  const context = await buildContext(editor);

  if (!context) {
    vscode.window.showErrorMessage(
      'Analyse for TC: cursor is not inside a class or interface.',
    );
    return;
  }

  const workspaceRoot =
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
  const adrs = workspaceRoot ? findAdrs(workspaceRoot) : [];
  const { dependencies, mode }: ManualContext =
    dependenciesFor === undefined
      ? { mode: 'single-file' }
      : await dependenciesFor(
          editor.document.uri.toString(),
          editor.document.getText(),
        );

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Analysing for TC…',
      cancellable: false,
    },
    async () => {
      // The command offers no cancel button, so this signal never aborts.
      const outcome = await detectTechnicalCredit(
        dependencies === undefined
          ? { context, adrs }
          : { context, adrs, dependencies },
        client,
        new AbortController().signal,
      );

      if (!outcome.ok) {
        const { failure } = outcome;
        const reason =
          failure.kind === 'failed'
            ? failure.message
            : failure.kind === 'timeout'
              ? 'a Claude call timed out'
              : 'cancelled';
        vscode.window.showErrorMessage(`Analyse for TC failed: ${reason}`);
        return;
      }

      if (outcome.findings.length === 0) {
        vscode.window.showInformationMessage('No TC detected in this class.');
        return;
      }

      try {
        const comments = outcome.findings.map((r) =>
          formatTCComment(r, context.insertIndent, mode),
        );
        await controller.previewAll(editor, comments, context.insertLine);
      } catch (e) {
        vscode.window.showErrorMessage(`Analyse for TC failed: ${e}`);
      }
    },
  );
}
