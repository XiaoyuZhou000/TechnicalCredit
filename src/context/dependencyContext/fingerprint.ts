import { createHash } from 'crypto';

import {
  OMISSION_ORDER,
  type Omissions,
} from '@/context/dependencyContext/types';

/** What the fingerprint of an analysis with context is computed from (research R2). */
export interface FingerprintedContext {
  readonly candidates: readonly {
    readonly uri: string;
    readonly contentHash: string;
  }[];
  readonly omitted: Omissions;
  readonly indexIncomplete: boolean;
}

/** Domain separation: a context fingerprint can't coincide with a file's content hash. */
const TAG = 'technicalcredit.analysis-fingerprint.v1';

/**
 * Card 21 (constitution III): the key a result is filed under within its file's cache scope.
 * Without context it is A's content hash, exactly what the cache stored before card 21, so every
 * single-file entry keeps its hits. With context it is a SHA-256 over everything the context's
 * prompt section depends on besides the summaries' own text, which the hashes cover: the
 * dependencies sorted by URI (selection order never matters), the omission counts and the
 * index-complete flag (clarification Q3). Always 64 lowercase hex, so the stored format is
 * unchanged.
 */
export function analysisFingerprint(
  contentHash: string,
  context: FingerprintedContext | undefined,
  contextVersion: string,
): string {
  if (context === undefined) {
    return contentHash;
  }
  const pairs = context.candidates
    .map((c) => [c.uri, c.contentHash] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const omissions = OMISSION_ORDER.flatMap((reason) => {
    const count = context.omitted[reason];
    return count !== undefined && count > 0 ? [[reason, count] as const] : [];
  });
  const canonical = JSON.stringify([
    TAG,
    contentHash,
    contextVersion,
    pairs,
    omissions,
    context.indexIncomplete,
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
