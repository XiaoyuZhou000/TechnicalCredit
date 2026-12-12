import * as fs from 'fs';
import * as path from 'path';

import { buildContextFromSource } from '../../context/buildContext';
import { setExtensionPath } from '../../context/javaParser';
import { SYSTEM_PROMPT } from '../../prompts/systemPrompt';
import { createUserPrompt } from '../../prompts/userPrompts';
import { callClaude } from '../../utils/claude';
import {
  createHeuristicPrompt,
  HEURISTIC_CATEGORIES,
} from '../../prompts/heuristics';
import type { HeuristicCategory } from '../../prompts/heuristics';
import { TCResult } from '../../comment/tcResult';

setExtensionPath(path.join(__dirname, '../../../'));

const mockSourceCache = new Map<string, string>();

function readMockSource(sourceFile: string): string {
  let source = mockSourceCache.get(sourceFile);
  if (source === undefined) {
    source = fs.readFileSync(
      path.resolve(__dirname, '../mockCode', sourceFile),
      'utf-8',
    );
    mockSourceCache.set(sourceFile, source);
  }
  return source;
}

/**
 * Sends the construct named `name` to Claude using the full production
 * context path (buildContextFromSource → createUserPrompt) and the
 * heuristic-specific system prompt, then returns the parsed TCResult.
 *
 * @param name - Type name exactly as declared in the mock source file, e.g. "OrderMetrics".
 * @param heuristic - The heuristic category whose prompt should be appended to the system prompt.
 * @param sourceFile - File under src/test/mockCode to read from, or an absolute
 *   path to a mock file elsewhere (e.g. next to the test). Defaults to "MockTest.java".
 * @throws If `heuristic` is not a known category, the construct cannot be
 *   found, or context cannot be built.
 */
export async function analyseConstruct(
  name: string,
  heuristic: HeuristicCategory,
  sourceFile: string = 'MockTest.java',
): Promise<TCResult> {
  // A cast like `'prototype' as HeuristicCategory` gets past the type checker,
  // and createHeuristicPrompt would then append the text "undefined" and still
  // spend a billed call. Fail before reaching Claude instead.
  if (!HEURISTIC_CATEGORIES.includes(heuristic)) {
    throw new Error(
      `Unknown heuristic category "${heuristic}". Expected one of: ${HEURISTIC_CATEGORIES.join(', ')}.`,
    );
  }

  const mockSource = readMockSource(sourceFile);
  const mockLines = mockSource.split('\n');
  const fileName = path.basename(sourceFile);

  const anchorLine = mockLines.findIndex((line) =>
    new RegExp(`\\b(class|interface)\\s+${name}\\b`).test(line),
  );

  if (anchorLine === -1) {
    throw new Error(`${fileName} has no construct named "${name}".`);
  }

  const context = await buildContextFromSource(
    mockSource,
    anchorLine,
    0,
    'java',
    fileName,
  );

  if (!context) {
    throw new Error(`buildContextFromSource returned null for "${name}".`);
  }

  const userMessage = createUserPrompt(context);
  const systemMessage = `${SYSTEM_PROMPT}\n\n${createHeuristicPrompt(heuristic)}`;

  return callClaude<TCResult>(systemMessage, userMessage);
}
