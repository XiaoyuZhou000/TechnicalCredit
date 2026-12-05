import {
  buildDependencyContext,
  promptContext,
  type BuildDeps,
} from '@/context/dependencyContext/build';
import {
  describeSelection,
  selectDependencies,
  type ImportSource,
} from '@/context/dependencyContext/select';
import type {
  ManualContext,
  ProfileSettings,
} from '@/context/dependencyContext/types';

export interface ManualContextDeps extends BuildDeps {
  readonly index: ImportSource;
}

/**
 * Card 20 US5 (FR-027, FR-028): the context "Analyse for TC" adds, the same the background
 * builds for the same file. Only under one-hop scope with MFTC applied to manual analysis too;
 * otherwise it reads nothing and the manual input is byte-identical to before. The manual
 * command still bypasses the background cache and scheduler: this only builds the context.
 */
export async function manualDependencyContext(
  target: { readonly fileUri: string; readonly content: string },
  settings: ProfileSettings,
  deps: ManualContextDeps,
): Promise<ManualContext> {
  if (
    settings.scope !== 'oneHopImports' ||
    settings.applicability !== 'backgroundAndManual'
  ) {
    return { mode: 'single-file' };
  }
  const { selection, report } = selectDependencies(
    { fileUri: target.fileUri, contentHash: deps.hash(target.content) },
    settings.scope,
    deps.index,
    deps.limits,
  );
  if (report !== undefined) {
    deps.log(describeSelection(target.fileUri, report));
  }
  if (selection === undefined) {
    return { mode: 'single-file-no-imports' };
  }
  // The command offers no cancel, so its build is never aborted.
  const dependencies = promptContext(
    await buildDependencyContext(
      target.fileUri,
      selection,
      deps,
      new AbortController().signal,
    ),
  );
  return dependencies === undefined
    ? { mode: 'single-file-no-imports' }
    : { dependencies, mode: 'multi-file' };
}
