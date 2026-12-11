import type { IndexedImport, Resolution } from '@/background/imports/types';

/** What resolution reads from the index: declarations by qualified name, and declared packages. */
export interface DeclarationTable {
  /** Qualified top-level type name → one URI per declaration (a duplicate in one file counts twice). */
  readonly byName: ReadonlyMap<string, readonly string[]>;
  /** Package name → number of indexed files declaring it. */
  readonly packages: ReadonlyMap<string, number>;
}

/** The dotted prefixes of `name`, longest first, excluding `name` itself. */
function properPrefixes(name: string): string[] {
  const parts = name.split('.');
  const prefixes: string[] = [];
  for (let end = parts.length - 1; end >= 1; end--) {
    prefixes.push(parts.slice(0, end).join('.'));
  }
  return prefixes;
}

/**
 * The declarations an explicit single-type import refers to: an exact top-level type, else the
 * longest prefix that is one (a member-type import such as `p.Outer.Inner`, clarification Q3).
 */
function candidatesFor(
  name: string,
  table: DeclarationTable,
): readonly string[] | undefined {
  const exact = table.byName.get(name);
  if (exact !== undefined && exact.length > 0) {
    return exact;
  }
  for (const prefix of properPrefixes(name)) {
    const enclosing = table.byName.get(prefix);
    if (enclosing !== undefined && enclosing.length > 0) {
      return enclosing;
    }
  }
  return undefined;
}

function resolution(
  entry: IndexedImport,
  outcome: Resolution['outcome'],
  target: string | null = null,
  candidates: readonly string[] = [],
): Resolution {
  return Object.freeze({
    name: entry.name,
    line: entry.line,
    outcome,
    target,
    candidates: Object.freeze([...candidates]),
  });
}

/**
 * Card 19's resolution rules, in order: `static`, `wildcard`, an exact or member-type match (one
 * declaration resolves, or is `self`; several are `ambiguous`), then `unresolved` when some prefix
 * is a declared package, else `external` (clarification Q5). Pure, and never follows the target's
 * own imports.
 */
export function resolveImports(
  fileUri: string,
  imports: readonly IndexedImport[],
  table: DeclarationTable,
): readonly Resolution[] {
  return Object.freeze(
    imports.map((entry): Resolution => {
      if (entry.kind === 'static') {
        return resolution(entry, 'static');
      }
      if (entry.kind === 'wildcard') {
        return resolution(entry, 'wildcard');
      }
      const candidates = candidatesFor(entry.name, table);
      if (candidates === undefined) {
        const declared = properPrefixes(entry.name).some((prefix) =>
          table.packages.has(prefix),
        );
        return resolution(entry, declared ? 'unresolved' : 'external');
      }
      if (candidates.length > 1) {
        const sorted = [...new Set(candidates)].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
        return resolution(entry, 'ambiguous', null, sorted);
      }
      const [target] = candidates;
      if (target === fileUri) {
        return resolution(entry, 'self');
      }
      return resolution(entry, 'resolved', target ?? null);
    }),
  );
}
