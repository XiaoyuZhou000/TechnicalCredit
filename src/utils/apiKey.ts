import dotenv from 'dotenv';

export const API_KEY_NAME = 'ANTHROPIC_API_KEY';

/**
 * Card 15: which Claude key to use. `.env` takes precedence over the shell; the shell's key is
 * used only when `.env` has none. Pure (no file access, no SDK), so it is tested offline.
 */
export function resolveApiKey(
  envFileText: string | undefined,
  shellKey: string | undefined,
): string | undefined {
  const fromFile =
    envFileText === undefined
      ? undefined
      : dotenv.parse(envFileText)[API_KEY_NAME];
  if (fromFile !== undefined && fromFile !== '') {
    return fromFile;
  }
  return shellKey !== undefined && shellKey !== '' ? shellKey : undefined;
}
