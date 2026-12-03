import type { DeclarationKind, ImportKind } from '@/context/javaParser';

/** Why an import of an open file is left out of one-hop context (card 19). */
export type ReasonKind =
  | 'wildcard'
  | 'static'
  | 'external'
  | 'unresolved'
  | 'ambiguous'
  | 'self';

/** The fixed order reason kinds are reported in. */
export const REASON_KINDS: readonly ReasonKind[] = [
  'wildcard',
  'static',
  'external',
  'unresolved',
  'ambiguous',
  'self',
];

/** One import of an open file. */
export interface Resolution {
  /** Dotted, as written. */
  readonly name: string;
  /** Zero-based, in the importing file's text. */
  readonly line: number;
  readonly outcome: 'resolved' | ReasonKind;
  /** The resolved file's URI, when `outcome` is `'resolved'`. */
  readonly target: string | null;
  /** Sorted URIs, when `outcome` is `'ambiguous'`. */
  readonly candidates: readonly string[];
}

export interface ResolutionView {
  readonly uri: string;
  /** The index was complete when this was computed; `external` and `unresolved` are final only then. */
  readonly complete: boolean;
  /** In the file's import order. */
  readonly resolutions: readonly Resolution[];
}

export interface ImportersView {
  readonly uri: string;
  readonly complete: boolean;
  /** Sorted URIs of the open files with at least one import resolved to `uri`. */
  readonly importers: readonly string[];
}

export type SkipReason = 'excluded' | 'tooLarge' | 'fileLimit' | 'unreadable';

export interface IndexStatus {
  /** Every folder scan finished, none was cut short by a bound, and the index wasn't disposed mid-scan. */
  readonly complete: boolean;
  readonly indexed: number;
  readonly open: number;
  /** Files not indexed, by reason. `unreadable` includes files that couldn't be parsed. */
  readonly skipped: Readonly<Record<SkipReason, number>>;
  /** Parses run since the index started. */
  readonly parses: number;
}

/** Sent once per applied update that changed a resolution or a file's importers. URIs only. */
export interface IndexChange {
  readonly resolutionsChanged: readonly string[];
  readonly importersChanged: readonly string[];
}

/**
 * Card 22: sent once per applied update that can change another open file's one-hop context,
 * after the first scan has ended. Metadata only; the scheduler decides what, if anything, to do.
 */
export interface DependencyChange {
  /** The file whose entry was applied. */
  readonly changed: string;
  /** The snapshot's `observedAt` for an open document, else the index's `now()` when applied. */
  readonly observedAt: number;
  /**
   * Sorted, unique, non-empty URIs of open files other than `changed`: its importers before and
   * after the update when its content changed, and every open file whose resolutions changed.
   */
  readonly dependents: readonly string[];
}

/** How core reads files that aren't open. Both resolve `undefined` rather than throwing. */
export interface DiskReader {
  /** Size in bytes, or `undefined` when the file doesn't exist. */
  stat(uri: string): Promise<number | undefined>;
  /** UTF-8 text, or `undefined` when the file can't be read. */
  read(uri: string): Promise<string | undefined>;
}

export interface IndexedImport {
  readonly kind: ImportKind;
  readonly name: string;
  readonly line: number;
}

export interface IndexedDeclaration {
  readonly kind: DeclarationKind;
  readonly name: string;
}

/** One indexed Java file: metadata only, never its text. */
export interface IndexEntry {
  readonly uri: string;
  readonly workspaceId: string;
  readonly source: 'open' | 'disk';
  /** Open entries only; for diagnostics, never for ordering. */
  readonly documentVersion: number | null;
  /** SHA-256 hex of the indexed text. */
  readonly contentHash: string;
  readonly packageName: string | null;
  readonly declarations: readonly IndexedDeclaration[];
  readonly imports: readonly IndexedImport[];
  readonly hasSyntaxErrors: boolean;
}
