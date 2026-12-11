import type { Node } from 'web-tree-sitter';

/** How an import is written: only `single` can resolve to a workspace file (card 19). */
export type ImportKind = 'single' | 'static' | 'wildcard';

export interface OutlineImport {
  readonly kind: ImportKind;
  /** Dotted, without a trailing `.*`. */
  readonly name: string;
  /** Zero-based, in the parsed text. */
  readonly line: number;
  /** The statement has no error or missing token. */
  readonly complete: boolean;
}

/** Records and annotation types count as importable declarations, never as analysis targets. */
export type DeclarationKind =
  | 'class'
  | 'interface'
  | 'enum'
  | 'record'
  | 'annotation';

export interface OutlineDeclaration {
  readonly kind: DeclarationKind;
  readonly name: string;
  readonly complete: boolean;
}

export type OutlineResult =
  | {
      readonly ok: true;
      readonly packageName: string | null;
      readonly packageComplete: boolean;
      readonly imports: readonly OutlineImport[];
      readonly declarations: readonly OutlineDeclaration[];
      readonly hasSyntaxErrors: boolean;
    }
  | { readonly ok: false };

const DECLARATION_KINDS = new Map<string, DeclarationKind>([
  ['class_declaration', 'class'],
  ['interface_declaration', 'interface'],
  ['enum_declaration', 'enum'],
  ['record_declaration', 'record'],
  ['annotation_type_declaration', 'annotation'],
]);

/** The dotted name of a package or import; whitespace inside a qualified name is dropped. */
function dottedName(node: Node): string | null {
  const name = node.namedChildren.find(
    (child) =>
      child !== null &&
      (child.type === 'identifier' || child.type === 'scoped_identifier'),
  );
  return name ? name.text.replace(/\s+/g, '') : null;
}

function importKind(node: Node): ImportKind {
  if (node.children.some((child) => child?.type === 'static')) {
    return 'static';
  }
  return node.namedChildren.some((child) => child?.type === 'asterisk')
    ? 'wildcard'
    : 'single';
}

/**
 * Reads the package, imports and top-level type declarations from a parsed tree: only the
 * root's direct children, so nested types and local declarations never count.
 */
export function outlineOf(root: Node): Extract<OutlineResult, { ok: true }> {
  let packageName: string | null = null;
  let packageComplete = false;
  const imports: OutlineImport[] = [];
  const declarations: OutlineDeclaration[] = [];
  for (const node of root.namedChildren) {
    if (node === null) {
      continue;
    }
    if (node.type === 'package_declaration') {
      const name = dottedName(node);
      if (name !== null && packageName === null) {
        packageName = name;
        packageComplete = !node.hasError;
      }
      continue;
    }
    if (node.type === 'import_declaration') {
      const name = dottedName(node);
      if (name !== null) {
        imports.push({
          kind: importKind(node),
          name,
          line: node.startPosition.row,
          complete: !node.hasError,
        });
      }
      continue;
    }
    const kind = DECLARATION_KINDS.get(node.type);
    const name = node.childForFieldName('name')?.text;
    if (kind !== undefined && name !== undefined) {
      declarations.push({ kind, name, complete: !node.hasError });
    }
  }
  return {
    ok: true,
    packageName,
    packageComplete,
    imports,
    declarations,
    hasSyntaxErrors: root.hasError,
  };
}
