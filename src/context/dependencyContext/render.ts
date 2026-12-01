/** Card 20: a summary's path and its size limit (FR-010, research R5). */

/** `uri` relative to its workspace folder, so the prompt doesn't vary between machines. */
export function relativePath(uri: string, workspaceId: string): string {
  const prefix = workspaceId.endsWith('/') ? workspaceId : `${workspaceId}/`;
  return uri.startsWith(prefix) ? uri.slice(prefix.length) : uri;
}

export function sizeOf(lines: readonly string[]): number {
  return lines.join('\n').length;
}

function marker(dropped: number): string {
  return `  // … ${dropped} more members omitted`;
}

/**
 * The lines as they fit in `maxChars`: whole lines are dropped from the end and replaced by one
 * line saying how many, which counts towards the limit.
 */
export function renderSummary(
  lines: readonly string[],
  maxChars: number,
): { readonly lines: readonly string[]; readonly droppedMembers: number } {
  if (sizeOf(lines) <= maxChars) {
    return { lines, droppedMembers: 0 };
  }
  for (let kept = lines.length - 1; kept >= 0; kept--) {
    const candidate = [...lines.slice(0, kept), marker(lines.length - kept)];
    if (sizeOf(candidate) <= maxChars) {
      return { lines: candidate, droppedMembers: lines.length - kept };
    }
  }
  return { lines: [marker(lines.length)], droppedMembers: lines.length };
}
