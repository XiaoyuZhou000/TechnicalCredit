import * as vscode from 'vscode';

import { buildContext } from '@/context/buildContext';
import type { DependencyContext } from '@/context/dependencyContext/types';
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
 * Card 20: the one-hop context for a file's text, or `undefined` for the unchanged single-file
 * input. Returns `undefined` without reading anything unless the user applied one-hop scope to
 * manual analysis too.
 */
export type ManualDependencies = (
  fileUri: string,
  content: string,
) => Promise<DependencyContext | undefined>;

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
  const dependencies = await dependenciesFor?.(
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
        // Card 25: interim until the manual provider reports its own mode (tasks T034).
        const mode = dependencies === undefined ? 'single-file' : 'multi-file';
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
