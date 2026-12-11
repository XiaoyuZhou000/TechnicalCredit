import { TcContext } from '@/context/buildContext';
import {
  describeOmissions,
  type DependencyContext,
} from '@/context/dependencyContext/types';

export function createUserPrompt(
  context: TcContext,
  dependencies?: DependencyContext,
) {
  const prompt = [
    `Analyse the following code construct for Technical Credit patterns.`,
    `File: ${context.fileName}`,
    `Language: ${context.language}`,
    context.importLines.length > 0
      ? `Imports:\n${context.importLines.join('\n')}`
      : null,
    `Pre-extracted construct metrics (tree-sitter):\n${JSON.stringify(context.constructMetrics, null, 2)}`,
    `Class source:\n${context.constructMetrics.classSource}`,
  ]
    .filter(Boolean)
    .join('\n');
  // Card 20: without context, the prompt above is the single-file prompt, byte for byte.
  return dependencies === undefined
    ? prompt
    : `${prompt}\n${createDependencySection(dependencies)}`;
}

/** Card 20 (research R6): read-only context, after A's construct, honest about what is missing. */
export function createDependencySection(
  dependencies: DependencyContext,
): string {
  const omissions = describeOmissions(dependencies.omitted);
  return [
    'Dependency context (read-only; analyse only the construct above, and report no finding for these files):',
    dependencies.summaries
      .map((summary) => [`File: ${summary.path}`, ...summary.lines].join('\n'))
      .join('\n\n'),
    omissions === '' ? null : `Omitted: ${omissions}`,
    dependencies.partial
      ? 'This context is partial: the construct may depend on code not shown here.'
      : null,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}
