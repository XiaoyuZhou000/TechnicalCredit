import { fileUri, javaFile, ROOT2 } from '@/test/background/memoryWorkspace';
import { FIXTURE_PATHS, fixtureText } from '@/test/context/oneHopWorkspace';

/**
 * MFTC-24: fixture workspaces for the one-hop end-to-end suites (research R5). Fixed text only,
 * so every content hash and fingerprint is the same on every run.
 */

export type Files = Readonly<Record<string, string>>;

/** Card 20's `fixtures/onehop/` workspace: A is `app/OrderService.java`. */
export function mainWorkspace(): Files {
  return Object.fromEntries(
    FIXTURE_PATHS.map((relative) => [fileUri(relative), fixtureText(relative)]),
  );
}

export const SERVICE_PATH = 'app/OrderService.java';

/** A class with `count` public methods, so its summary has a predictable size. */
function withMethods(pkg: string, name: string, count: number): string {
  const methods = Array.from(
    { length: count },
    (_, n) =>
      `  public int ${name.toLowerCase()}MeasurementNumber${n}(int value) {\n    return value;\n  }\n`,
  ).join('\n');
  return `package ${pkg};\n\npublic class ${name} {\n${methods}}\n`;
}

/** A target that uses its imports, so each import is plausibly needed. */
function target(pkg: string, name: string, imports: readonly string[]): string {
  return javaFile({
    pkg,
    imports,
    types: [name],
    body: '\n  int size() {\n    return 0;\n  }\n',
  });
}

export const NO_IMPORTS_PATH = 'app/Plain.java';

export function noImports(): Files {
  return { [fileUri(NO_IMPORTS_PATH)]: target('app', 'Plain', []) };
}

export const SHAPES_PATH = 'app/Shapes.java';
export const SHAPES_B = fileUri('domain/Ledger.java');

/**
 * One resolvable import beside one of each kind that must add no summary. `domain.Missing` is
 * unresolved, not external, because its package is declared in the workspace.
 */
export function shapes(): Files {
  return {
    [fileUri(SHAPES_PATH)]: target('app', 'Shapes', [
      'domain.Ledger',
      'domain.Missing',
      'domain.*',
      'static domain.Ledger.ZERO',
      'java.util.List',
      'app.Shapes',
    ]),
    [SHAPES_B]: withMethods('domain', 'Ledger', 2),
  };
}

export const AMBIGUOUS_PATH = 'app/Twice.java';

/** `domain.Dup` is declared under both roots, so the import resolves to neither. */
export function ambiguous(): Files {
  return {
    [fileUri(AMBIGUOUS_PATH)]: target('app', 'Twice', ['domain.Dup']),
    [fileUri('domain/Dup.java')]: withMethods('domain', 'Dup', 1),
    [fileUri('domain/Dup.java', ROOT2)]: withMethods('domain', 'Dup', 1),
  };
}

export const CROSS_ROOT_PATH = 'app/Remote.java';
export const CROSS_ROOT_B = fileUri('shared/Shared.java');

/** A under `ROOT2` imports B under `ROOT`. */
export function crossRoot(): Files {
  return {
    [fileUri(CROSS_ROOT_PATH, ROOT2)]: target('app', 'Remote', [
      'shared.Shared',
    ]),
    [CROSS_ROOT_B]: withMethods('shared', 'Shared', 2),
  };
}

export const MANY_PATH = 'app/Many.java';
export const MANY_NAMES = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `Dep${n}`);

/** Nine resolvable imports with long summaries: past both the file and the total bound. */
export function manyImports(): Files {
  return {
    [fileUri(MANY_PATH)]: target(
      'app',
      'Many',
      MANY_NAMES.map((name) => `deps.${name}`),
    ),
    ...Object.fromEntries(
      MANY_NAMES.map((name) => [
        fileUri(`deps/${name}.java`),
        withMethods('deps', name, 12),
      ]),
    ),
  };
}

export const MUTUAL_A = 'mutual/Left.java';
export const MUTUAL_B = 'mutual/Right.java';

/** A and B import each other. */
export function mutual(): Files {
  return {
    [fileUri(MUTUAL_A)]: target('mutual', 'Left', ['mutual.Right']),
    [fileUri(MUTUAL_B)]: target('mutual', 'Right', ['mutual.Left']),
  };
}

/**
 * Card 20's `Order.java` with its one public method renamed: its summary, and so A's
 * fingerprint, change. A comment-only edit would change neither.
 */
export function renamedOrder(text: string, name = 'totalQuantity'): string {
  return text.replace('public int lineCount()', `public int ${name}()`);
}

export const DEPENDENCY_SECTION = 'Dependency context (read-only;';
export const PARTIAL =
  'This context is partial: the construct may depend on code not shown here.';

/** 0-based lines declaring a top-level type. */
export function typeLines(text: string): number[] {
  return text
    .split(/\r?\n/)
    .flatMap((line, n) =>
      /^(public )?(abstract )?(class|interface|enum) /.test(line) ? [n] : [],
    );
}

/** The heuristic prompts sent with `uri` as their target, in call order. */
export function promptsFor(
  calls: readonly { readonly kind: string; readonly user: string }[],
  uri: string,
): string[] {
  const target = `File: ${uri.replace(/^file:\/\//, '')}\n`;
  return calls
    .filter((call) => call.kind === 'heuristic')
    .map((call) => call.user)
    .filter((user) => user.includes(target));
}

/** The dependency section of a prompt, or `undefined` when it has none. */
export function sectionOf(prompt: string): string | undefined {
  const at = prompt.indexOf(DEPENDENCY_SECTION);
  return at < 0 ? undefined : prompt.slice(at);
}

/** The summaries' paths in a prompt's dependency section, in order. */
export function summarised(prompt: string): string[] {
  return [...(sectionOf(prompt) ?? '').matchAll(/^File: (.+)$/gm)].map(
    (match) => match[1] ?? '',
  );
}
