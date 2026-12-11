import type { Node } from 'web-tree-sitter';

/**
 * Card 20: a dependency's structure as plain lines (research R5): its package, each top-level
 * type's header, and each non-private member's declaration. Lines are rebuilt from tokens,
 * never copied as source spans, and comments, bodies, initialisers and annotation arguments are
 * never visited, so none of their text can reach a summary (FR-015).
 */
export type SummaryResult =
  | {
      readonly ok: true;
      readonly hasSyntaxErrors: boolean;
      readonly lines: readonly string[];
    }
  | { readonly ok: false };

const TYPE_DECLARATIONS = new Set([
  'class_declaration',
  'interface_declaration',
  'enum_declaration',
  'record_declaration',
  'annotation_type_declaration',
]);

const BODIES = new Set([
  'class_body',
  'interface_body',
  'enum_body',
  'annotation_type_body',
  'block',
  'constructor_body',
]);

/** Subtrees that are source text rather than structure. */
const SKIPPED = new Set([
  'line_comment',
  'block_comment',
  'annotation_argument_list',
]);

const NO_SPACE_BEFORE = new Set([',', ';', ')', ']', '>', '.', '...']);
const NO_SPACE_AFTER = new Set(['(', '[', '<', '.', '@']);
const ATTACHED = new Set(['<', '(', '[']);

const MEMBER_INDENT = '  ';

function leaves(node: Node, out: string[]): void {
  if (SKIPPED.has(node.type)) {
    return;
  }
  if (node.childCount === 0) {
    out.push(node.text);
    return;
  }
  for (const child of node.children) {
    if (child !== null) {
      leaves(child, out);
    }
  }
}

/** Java tokens joined the way they are usually written: `List<K>`, `f(int x, int... y)`. */
function joinTokens(tokens: readonly string[]): string {
  let text = '';
  let previous: string | undefined;
  for (const token of tokens) {
    const space =
      previous !== undefined &&
      !NO_SPACE_BEFORE.has(token) &&
      !NO_SPACE_AFTER.has(previous) &&
      !(ATTACHED.has(token) && /\w$/.test(previous));
    text += (space ? ' ' : '') + token;
    previous = token;
  }
  return text;
}

function render(node: Node): string {
  const tokens: string[] = [];
  leaves(node, tokens);
  return joinTokens(tokens);
}

/** Renders a declaration's children up to (not including) `stop`, skipping bodies and `;`. */
function declaration(node: Node, stopAt?: string): string {
  let text = '';
  let previous: Node | undefined;
  let previousPart = '';
  for (const child of node.children) {
    if (child === null || SKIPPED.has(child.type) || child.type === ';') {
      continue;
    }
    if (BODIES.has(child.type) || child.type === stopAt) {
      break;
    }
    const part = render(child);
    if (part === '') {
      continue;
    }
    // `Order<T>`, `copy(List<K> source)`, `value()`: attached to the name they follow. A
    // generic method's `<K>` follows its modifiers, not a name, so it keeps its space.
    const attached =
      (previous?.type === 'identifier' && ATTACHED.has(part.charAt(0))) ||
      NO_SPACE_BEFORE.has(part) ||
      NO_SPACE_AFTER.has(previousPart);
    text += text === '' || attached ? part : ` ${part}`;
    previous = child;
    previousPart = part;
  }
  return text;
}

function isPrivate(node: Node): boolean {
  const modifiers = node.namedChildren.find(
    (child) => child?.type === 'modifiers',
  );
  return (
    modifiers?.children.some((child) => child?.type === 'private') ?? false
  );
}

/** `int count, total;` without initialisers; array dimensions stay with each name. */
function field(node: Node): string {
  const head: string[] = [];
  const names: string[] = [];
  for (const child of node.namedChildren) {
    if (child === null || SKIPPED.has(child.type)) {
      continue;
    }
    if (child.type === 'variable_declarator') {
      const name = child.childForFieldName('name')?.text ?? '';
      const dimensions = child.namedChildren
        .filter((part) => part?.type === 'dimensions')
        .map((part) => (part === null ? '' : render(part)))
        .join('');
      names.push(`${name}${dimensions}`);
    } else {
      head.push(render(child));
    }
  }
  return `${[...head, names.join(', ')].join(' ')};`;
}

function member(node: Node): string | undefined {
  if (isPrivate(node)) {
    return undefined;
  }
  switch (node.type) {
    case 'field_declaration':
    case 'constant_declaration':
      return field(node);
    case 'method_declaration':
    case 'constructor_declaration':
    case 'compact_constructor_declaration':
      return `${declaration(node)};`;
    case 'annotation_type_element_declaration':
      return `${declaration(node, 'default')};`;
    default:
      // A nested type contributes its header only.
      return TYPE_DECLARATIONS.has(node.type) ? declaration(node) : undefined;
  }
}

function membersOf(body: Node, out: string[]): void {
  for (const child of body.namedChildren) {
    if (child === null) {
      continue;
    }
    if (child.type === 'enum_body_declarations') {
      membersOf(child, out);
      continue;
    }
    const line = member(child);
    if (line !== undefined) {
      out.push(MEMBER_INDENT + line);
    }
  }
}

function typeLines(node: Node, out: string[]): void {
  out.push(declaration(node));
  const body = node.childForFieldName('body');
  if (body === null) {
    return;
  }
  if (node.type === 'enum_declaration') {
    const constants = body.namedChildren
      .filter((child) => child?.type === 'enum_constant')
      .map((child) => child?.childForFieldName('name')?.text ?? '')
      .filter((name) => name !== '');
    if (constants.length > 0) {
      out.push(`${MEMBER_INDENT}${constants.join(', ')};`);
    }
  }
  membersOf(body, out);
}

/** The summary lines of a parsed file, from the root's direct children only. */
export function summaryOf(root: Node): Extract<SummaryResult, { ok: true }> {
  const lines: string[] = [];
  for (const node of root.namedChildren) {
    if (node === null) {
      continue;
    }
    if (node.type === 'package_declaration') {
      lines.push(`${declaration(node)};`);
    } else if (TYPE_DECLARATIONS.has(node.type) && !isPrivate(node)) {
      typeLines(node, lines);
    }
  }
  return { ok: true, hasSyntaxErrors: root.hasError, lines };
}
