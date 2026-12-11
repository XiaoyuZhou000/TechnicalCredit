/**
 * Card 19's bounds. Like the other defaults (constitution VII) they are code constants; the index
 * takes overrides only so tests can reach them with small workspaces.
 */
export const SKIPPED_FOLDERS: readonly string[] = [
  '.git',
  'node_modules',
  'target',
  'build',
  'out',
  'bin',
  '.gradle',
  '.idea',
  '.vscode',
];

/** Files larger than this (on disk, or as UTF-8 for an open document) are never parsed. */
export const MAX_INDEXED_FILE_BYTES = 512 * 1024;

/** Disk discovery stops after this many files; open documents don't count toward it. */
export const MAX_INDEXED_FILES = 20_000;

const SKIPPED = new Set(SKIPPED_FOLDERS);

/** True for `prefix` itself and for anything inside it, so `a/b` never matches `a/bc`. */
export function isUnder(prefix: string, uri: string): boolean {
  const folder = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return uri === prefix || uri.startsWith(folder);
}

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** True when a folder between the workspace folder and the file is one of `SKIPPED_FOLDERS`. */
export function isInSkippedFolder(workspaceId: string, uri: string): boolean {
  if (!isUnder(workspaceId, uri)) {
    return false;
  }
  const folders = uri
    .slice(workspaceId.length)
    .split('/')
    .filter((segment) => segment !== '')
    .slice(0, -1);
  return folders.some((segment) => SKIPPED.has(decoded(segment)));
}
