import { sha256Hex } from '@/background/cache/resultCache';
import { enumerateConstructs } from '@/context/enumerateConstructs';

const LINE_BREAK = /\r?\n/;

/**
 * Card 17: for each line where a type is declared, a key for that type's own code, used to
 * remember findings the engineer handled (see ARCHITECTURE.md, "Background suggestions (card
 * 17)").
 *
 * - A top-level type's key is the SHA-256 of its source span (card 12). The span starts at the
 *   declaration, so comment lines above it don't change the key, but any edit inside the type
 *   does.
 * - Other lines (nested types, or every line when the file has syntax errors or the parser is
 *   unavailable) fall back to a key for the line's own text.
 *
 * Never rejects: a parser failure gives the fallback keys.
 */
export async function typeKeysFor(
  content: string,
  fileName: string,
): Promise<ReadonlyMap<number, string>> {
  const keys = new Map<number, string>();
  content.split(LINE_BREAK).forEach((text, line) => {
    keys.set(line, `line:${sha256Hex(text.trim())}`);
  });
  try {
    const enumeration = await enumerateConstructs(content, fileName, 'java');
    if (enumeration.ok && !enumeration.hasSyntaxErrors) {
      for (const construct of enumeration.constructs) {
        keys.set(construct.line, `type:${sha256Hex(construct.source)}`);
      }
    }
  } catch {
    // The line keys stand.
  }
  return keys;
}
