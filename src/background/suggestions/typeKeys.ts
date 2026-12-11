import { sha256Hex } from '@/background/cache/resultCache';
import { MOCK_SUGGESTION_COMMENT } from '@/comment/formatComment';
import { enumerateConstructs } from '@/context/enumerateConstructs';

const LINE_BREAK = /\r?\n/;
const LABEL_START = /^\s*@TechnicalCredit\(\{\s*$/;
const LABEL_END = /^\s*\}\)\s*$/;

/**
 * A type's identity for remembering handled findings. `key` is what a read compares; `fallback`
 * is the type's line key, recorded alongside it so the identity survives the file gaining a
 * syntax error, when only line keys can be computed.
 */
export interface TypeIdentity {
  readonly key: string;
  readonly fallback: string;
}

/**
 * Card 17: for each line where a type is declared, an identity for that type's own code, used to
 * remember findings the engineer handled (see ARCHITECTURE.md, "Background suggestions (card
 * 17)").
 *
 * - Labeling text (a `@TechnicalCredit({ … })` block, as `formatTCComment` writes it, and the mock
 *   marker line) is blanked first, keeping line numbers. It isn't the type's code, and the block's
 *   form isn't valid Java (known issue 37), so leaving it in would break the parse.
 * - A top-level type's key is the SHA-256 of its source span (card 12), ignoring blank lines and
 *   indentation, so labeling text and comment lines above it don't change the key but any edit
 *   to its code does.
 * - Other lines (nested types, or every line when the file still has syntax errors or the parser
 *   is unavailable) use the line key: a hash of the line's own text.
 *
 * Never rejects: a parser failure gives the line keys.
 */
export async function typeKeysFor(
  content: string,
  fileName: string,
): Promise<ReadonlyMap<number, TypeIdentity>> {
  const lines = withoutLabels(content.split(LINE_BREAK));
  const keys = new Map<number, TypeIdentity>();
  lines.forEach((text, line) => {
    const fallback = `line:${sha256Hex(text.trim())}`;
    keys.set(line, { key: fallback, fallback });
  });
  try {
    const enumeration = await enumerateConstructs(
      lines.join('\n'),
      fileName,
      'java',
    );
    if (enumeration.ok && !enumeration.hasSyntaxErrors) {
      for (const construct of enumeration.constructs) {
        const known = keys.get(construct.line);
        if (known !== undefined) {
          keys.set(construct.line, {
            key: `type:${sha256Hex(codeOf(construct.source))}`,
            fallback: known.fallback,
          });
        }
      }
    }
  } catch {
    // The line keys stand.
  }
  return keys;
}

/** The lines with every complete labeling block and mock marker blanked; others unchanged. */
export function withoutLabels(lines: readonly string[]): string[] {
  const result = [...lines];
  for (let i = 0; i < result.length; i++) {
    if (result[i].trim() === MOCK_SUGGESTION_COMMENT) {
      result[i] = '';
      continue;
    }
    if (!LABEL_START.test(result[i])) {
      continue;
    }
    const end = result.findIndex((text, j) => j > i && LABEL_END.test(text));
    if (end === -1) {
      continue;
    }
    for (let j = i; j <= end; j++) {
      result[j] = '';
    }
    i = end;
  }
  return result;
}

function codeOf(source: string): string {
  return source
    .split(LINE_BREAK)
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .join('\n');
}
