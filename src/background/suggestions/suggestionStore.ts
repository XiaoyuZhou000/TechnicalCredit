import type { DetectorFinding } from '@/background/detector/detector';
import type { DeliveredResult } from '@/background/scheduler/scheduler';
import type { TypeIdentity } from '@/background/suggestions/typeKeys';
import type { AnalysisMode } from '@/comment/analysisMode';
import type { AnalysisScope } from '@/context/dependencyContext/types';

/** For each finding line, an identity for that type's own code; see `typeKeys.ts`. */
export type TypeKeys = (
  content: string,
  fileName: string,
) => Promise<ReadonlyMap<number, TypeIdentity>>;

/** What the editor knows about the open document when it asks. */
export interface SuggestionQuery {
  readonly fileUri: string;
  /** SHA-256 of the document's current text. */
  readonly contentHash: string;
  /** The background detector's version now. */
  readonly detectorVersion: string;
  readonly lineCount: number;
}

/** One hint: one type in one file, standing for that type's findings. */
export interface Suggestion {
  readonly fileUri: string;
  readonly line: number;
  readonly findings: readonly DetectorFinding[];
  /** From the mock detector: never to be presented as real Technical Credit advice. */
  readonly mock: boolean;
  /** The identity of this type's own code; a handled finding is remembered by it. */
  readonly typeIdentity?: TypeIdentity;
  /** What it was computed for; a click checks it again. */
  readonly identity: {
    readonly contentHash: string;
    readonly detectorVersion: string;
  };
  /** Card 21: imported files its one-hop context couldn't read, for the hint's note. */
  readonly unreadableDependencies?: number;
  /** Card 25: the analysis that produced it, for the hint title and the inserted comment. */
  readonly mode: AnalysisMode;
}

interface StoredResult {
  readonly contentHash: string;
  readonly detectorVersion: string;
  readonly findings: readonly DetectorFinding[];
  readonly typeKeys: ReadonlyMap<number, TypeIdentity>;
  /** Card 20: computed with one-hop context, so current only under one-hop scope. */
  readonly withContext: boolean;
  /** Card 21: imported files its context couldn't read; 0 when it read them all. */
  readonly unreadableDependencies: number;
  /** Card 23: the analysis fingerprint of a result with context; absent on the single-file path. */
  readonly fingerprint?: string;
  /** Card 25: as delivered; never worked out again from settings. */
  readonly mode: AnalysisMode;
}

const noKeys: TypeKeys = () => Promise.resolve(new Map());

function handledKey(
  fileUri: string,
  typeKey: string,
  category: string,
): string {
  return JSON.stringify([fileUri, typeKey, category]);
}

/**
 * Card 17: the one delivery boundary between background results and the labeling UI (see
 * ARCHITECTURE.md, "Background suggestions (card 17)"). Fresh results and cache hits arrive the
 * same way and replace the file's previous result. Nothing is decided on arrival: every read
 * checks that the result is for the document's current content and the active detector version,
 * so a stale result, cached or fresh, is never returned (constitution III, IX). Vscode-free; it
 * never edits anything.
 */
export class SuggestionStore {
  private readonly typeKeys: TypeKeys;
  private readonly scope: () => AnalysisScope;
  private readonly currentFingerprint?: (
    fileUri: string,
    contentHash: string,
  ) => string;
  private readonly results = new Map<string, StoredResult>();
  /** The newest delivery per file, so a slower older one can't overwrite it. */
  private readonly latest = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  /** Findings the engineer accepted or dismissed, by file, type key and category; this session only. */
  private readonly handled = new Set<string>();
  /** Files with pending previews: their suggestions are hidden until the previews are resolved. */
  private readonly pendingPreviews = new Set<string>();
  private deliveries = 0;
  private disposed = false;

  constructor(
    options: {
      readonly typeKeys?: TypeKeys;
      /** Card 20: the analysis scope now; read on every query, never cached. */
      readonly scope?: () => AnalysisScope;
      /**
       * Card 23: A's analysis fingerprint now, from index metadata only; read on every query.
       * Absent, results with context are checked exactly as before.
       */
      readonly currentFingerprint?: (
        fileUri: string,
        contentHash: string,
      ) => string;
    } = {},
  ) {
    this.typeKeys = options.typeKeys ?? noKeys;
    this.scope = options.scope ?? (() => 'currentFile');
    this.currentFingerprint = options.currentFingerprint;
  }

  async deliver(delivery: DeliveredResult): Promise<void> {
    if (this.disposed) {
      return;
    }
    const n = ++this.deliveries;
    this.latest.set(delivery.fileUri, n);
    let keys: ReadonlyMap<number, TypeIdentity>;
    try {
      keys = await this.typeKeys(delivery.content, delivery.fileUri);
    } catch {
      keys = new Map();
    }
    if (this.disposed || this.latest.get(delivery.fileUri) !== n) {
      return;
    }
    // The content itself isn't kept: only what reads need.
    this.results.set(delivery.fileUri, {
      contentHash: delivery.contentHash,
      detectorVersion: delivery.detectorVersion,
      findings: delivery.findings,
      typeKeys: keys,
      withContext: delivery.withContext === true,
      unreadableDependencies: delivery.unreadableDependencies ?? 0,
      mode: delivery.mode,
      ...(delivery.fingerprint !== undefined && {
        fingerprint: delivery.fingerprint,
      }),
    });
    this.notify();
  }

  /**
   * Card 23: the index reports that an update may affect these files. Reads already decide what
   * is current, so this only tells listeners, and only when a named file holds a result with
   * context; nothing is deleted.
   */
  dependenciesChanged(uris: readonly string[]): void {
    if (
      !this.disposed &&
      uris.some((uri) => this.results.get(uri)?.withContext === true)
    ) {
      this.notify();
    }
  }

  /** Card 23: something every read depends on changed, such as the analysis scope. */
  refresh(): void {
    if (!this.disposed) {
      this.notify();
    }
  }

  suggestionsFor(query: SuggestionQuery): readonly Suggestion[] {
    const stored = this.current(query);
    if (stored === undefined || this.pendingPreviews.has(query.fileUri)) {
      return [];
    }
    const byLine = new Map<number, DetectorFinding[]>();
    for (const finding of stored.findings) {
      if (finding.line < 0 || finding.line >= query.lineCount) {
        continue;
      }
      const identity = stored.typeKeys.get(finding.line);
      if (
        identity !== undefined &&
        this.handled.has(
          handledKey(query.fileUri, identity.key, finding.result.category),
        )
      ) {
        continue;
      }
      const group = byLine.get(finding.line) ?? [];
      group.push(finding);
      byLine.set(finding.line, group);
    }
    return [...byLine.entries()]
      .sort(([a], [b]) => a - b)
      .map(([line, findings]) => {
        const typeIdentity = stored.typeKeys.get(line);
        return Object.freeze({
          fileUri: query.fileUri,
          line,
          findings: Object.freeze(findings),
          mock: stored.detectorVersion.startsWith('mock:'),
          ...(typeIdentity !== undefined && { typeIdentity }),
          identity: Object.freeze({
            contentHash: stored.contentHash,
            detectorVersion: stored.detectorVersion,
          }),
          ...(stored.unreadableDependencies > 0 && {
            unreadableDependencies: stored.unreadableDependencies,
          }),
          mode: stored.mode,
        });
      });
  }

  /**
   * The engineer accepted or dismissed this finding: it isn't suggested again while its type's
   * code is unchanged, for the rest of the session. Its line key is recorded too, so a later
   * syntax error, which leaves only line keys, doesn't bring it back.
   */
  markHandled(fileUri: string, identity: TypeIdentity, category: string): void {
    this.handled.add(handledKey(fileUri, identity.key, category));
    this.handled.add(handledKey(fileUri, identity.fallback, category));
    this.notify();
  }

  /** How many previews the file has pending; while any are, its suggestions stay hidden. */
  setPendingPreviews(fileUri: string, count: number): void {
    const had = this.pendingPreviews.has(fileUri);
    if (count > 0) {
      this.pendingPreviews.add(fileUri);
    } else {
      this.pendingPreviews.delete(fileUri);
    }
    if (had !== count > 0) {
      this.notify();
    }
  }

  /** The same check again, right before a click opens a preview. */
  forPreview(
    query: SuggestionQuery & { readonly line: number },
  ): Suggestion | undefined {
    return this.suggestionsFor(query).find((s) => s.line === query.line);
  }

  fileClosed(fileUri: string): void {
    this.latest.delete(fileUri);
    if (this.results.delete(fileUri)) {
      this.notify();
    }
  }

  onChange(listener: () => void): () => void {
    if (this.disposed) {
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.results.clear();
    this.latest.clear();
  }

  private current(query: SuggestionQuery): StoredResult | undefined {
    const stored = this.results.get(query.fileUri);
    if (
      stored === undefined ||
      stored.contentHash !== query.contentHash ||
      stored.detectorVersion !== query.detectorVersion ||
      // Card 20 (FR-025): a result computed with context isn't shown outside one-hop scope.
      (stored.withContext && this.scope() !== 'oneHopImports')
    ) {
      return undefined;
    }
    // Card 23 (constitution XIV): a result with context is current only while every dependency
    // it summarised is unchanged. Hidden, not deleted, so it shows again if B comes back.
    if (
      stored.withContext &&
      this.currentFingerprint !== undefined &&
      (stored.fingerprint === undefined ||
        stored.fingerprint !==
          this.currentFingerprint(query.fileUri, query.contentHash))
    ) {
      return undefined;
    }
    return stored;
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A listener's failure is its own; other listeners still hear the change.
      }
    }
  }
}
