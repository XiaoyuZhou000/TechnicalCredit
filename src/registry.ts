import * as vscode from 'vscode';

import { analyseForTC, type ManualDependencies } from '@/analyse';
import { startBackgroundAgent } from '@/background/backgroundAgent';
import { PendingAnnotation } from '@/comment/pendingAnnotation';
import { callClaude } from '@/utils/claude';

/** Registers all commands, providers, and subscriptions for the extension. */
export function register(context: vscode.ExtensionContext): void {
  const annotationController = new PendingAnnotation();
  // Card 20: set once the Background Agent has started, below; the command runs only later.
  let dependenciesFor: ManualDependencies | undefined;

  context.subscriptions.push(
    // Disposes the pending annotation decoration and event emitter on deactivation.
    annotationController,

    // Surfaces Accept / Dismiss CodeLenses above any in-flight annotation preview.
    vscode.languages.registerCodeLensProvider(
      { scheme: 'file' },
      annotationController,
    ),

    // Finalizes the annotation: removes the styling and keeps the inserted text.
    vscode.commands.registerCommand(
      'technicalcredit.acceptTCComment',
      (id: string) => {
        annotationController.accept(id);
      },
    ),

    // Discards the annotation by deleting the inserted lines.
    vscode.commands.registerCommand(
      'technicalcredit.dismissTCComment',
      async (id: string) => await annotationController.dismiss(id),
    ),

    // Analyses the active editor selection for Technical Credit patterns.
    vscode.commands.registerCommand(
      'technicalcredit.analyseForTC',
      async () =>
        await analyseForTC(annotationController, callClaude, dependenciesFor),
    ),
  );

  // Background Agent: analysis in the background, and (card 17) its suggestions through the same
  // labeling controller as the manual command; see ARCHITECTURE.md.
  dependenciesFor = startBackgroundAgent(context, {
    annotations: annotationController,
  })?.dependenciesFor;
}
