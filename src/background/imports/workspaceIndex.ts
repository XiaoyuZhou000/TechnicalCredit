import type { OutlineResult } from '@/context/javaParser';
import {
  NO_WORKSPACE_ID,
  type FileClosedNotice,
  type FileSnapshot,
  type SnapshotSink,
} from '@/background/events/fileEvents';
import {
  resolveImports,
  type DeclarationTable,
} from '@/background/imports/resolveImports';
import {
  isInSkippedFolder,
  isUnder,
  MAX_INDEXED_FILE_BYTES,
  MAX_INDEXED_FILES,
} from '@/background/imports/skipRules';
import {
  REASON_KINDS,
  type DependencyChange,
  type DiskReader,
  type ImportersView,
  type IndexChange,
  type IndexedDeclaration,
  type IndexedImport,
  type IndexEntry,
  type IndexStatus,
  type Resolution,
  type ResolutionView,
  type SkipReason,
} from '@/background/imports/types';

export interface WorkspaceIndexOptions {
  readonly reader: DiskReader;
  readonly outline: (source: string) => Promise<OutlineResult>;
  readonly hash: (text: string) => string;
  /** Milliseconds; log stamps only. The index holds no timer. */
  readonly now: () => number;
  readonly log: (line: string) => void;
  /** Tests only; defaults to `MAX_INDEXED_FILE_BYTES`. */
  readonly maxFileBytes?: number;
  /** Tests only; defaults to `MAX_INDEXED_FILES`. */
  readonly maxFiles?: number;
}

/** What to do next for one URI; a newer event replaces it, so a burst is indexed once, at its latest. */
type Work =
  | { readonly kind: 'snapshot'; readonly snapshot: FileSnapshot }
  | { readonly kind: 'disk'; readonly workspaceId: string }
  | {
      readonly kind: 'remove';
      /** Kept out by its new owner's skip list rather than gone: counted, and owned by `owner`. */
      readonly excludedBy?: string;
    };

interface FileState {
  /** +1 on every accepted event; a result applies only while its generation is still the latest. */
  generation: number;
  open: boolean;
  pending: Work | undefined;
}

type ScanItem =
  | {
      readonly kind: 'file';
      readonly workspaceId: string;
      readonly uri: string;
    }
  | { readonly kind: 'end' };

type Outline = Extract<OutlineResult, { ok: true }>;

function sorted(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sameResolutions(
  a: readonly Resolution[] | undefined,
  b: readonly Resolution[] | undefined,
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function fqnOf(packageName: string | null, name: string): string | null {
  return packageName === null ? null : `${packageName}.${name}`;
}

/**
 * Card 19 (MFTC-19): a workspace-local index of Java files' packages, top-level declarations and
 * imports, which resolves each open file's direct single-type imports to one workspace file and
 * keeps the reverse relation. It discovers and never analyses (constitution XI): no detector,
 * cache, scheduler or live-gate call, no file text kept, and no timer. Vscode-free.
 *
 * Event methods only record and return. One async drain applies the latest pending work per
 * file, live events before the initial scan, and stops when there is nothing left to do.
 */
export class WorkspaceIndex implements SnapshotSink {
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private readonly files = new Map<string, FileState>();
  private readonly live = new Set<string>();
  private readonly scan: ScanItem[] = [];
  private readonly entries = new Map<string, IndexEntry>();
  private readonly byName = new Map<string, string[]>();
  private readonly packages = new Map<string, number>();
  private readonly table: DeclarationTable = {
    byName: this.byName,
    packages: this.packages,
  };
  private readonly skipped = new Map<string, SkipReason>();
  /** Disk files admitted by discovery, for the `maxFiles` bound. */
  private readonly admitted = new Set<string>();
  /**
   * Each recorded file's owning workspace folder: the innermost one that reported it, because
   * VS Code allows nested workspace folders and a parent's scan lists the child's files too.
   */
  private readonly owners = new Map<string, string>();
  /**
   * The open workspace folders whose own discovery reported each file. `findFiles` applies each
   * folder's `files.exclude`, so a folder that never reported a file excludes it (PR #26 review).
   */
  private readonly reporters = new Map<string, Set<string>>();
  private resolutions = new Map<string, readonly Resolution[]>();
  private importers = new Map<string, readonly string[]>();
  private readonly summaries = new Map<string, string>();
  private readonly listeners = new Set<(change: IndexChange) => void>();
  private readonly dependencyListeners = new Set<
    (change: DependencyChange) => void
  >();
  private readonly waiters: (() => void)[] = [];
  private pendingScans = 0;
  /** Folders whose last scan was cut short by the file-count bound. */
  private readonly truncatedFolders = new Set<string>();
  /** Removed workspace folders; their late scans and creations are ignored until re-added. */
  private readonly removedFolders = new Set<string>();
  /** Workspace folders that have reported in and not been removed: candidates to inherit files. */
  private readonly folders = new Set<string>();
  private abortedScan = false;
  private ready = false;
  /** Card 21: set once, when the first scan ends, however it ends; never cleared. */
  private scanEnded = false;
  private readonly scanEndedListeners = new Set<() => void>();
  private draining = false;
  private disposed = false;
  private parses = 0;

  constructor(private readonly options: WorkspaceIndexOptions) {
    this.maxFileBytes = options.maxFileBytes ?? MAX_INDEXED_FILE_BYTES;
    this.maxFiles = options.maxFiles ?? MAX_INDEXED_FILES;
  }

  // ---- SnapshotSink: synchronous, never throws, records only ----

  submit(snapshot: FileSnapshot): void {
    if (this.disposed) {
      return;
    }
    if (snapshot.workspaceId === NO_WORKSPACE_ID) {
      // Outside every workspace folder: never indexed. A file whose folder was just removed
      // leaves the index here.
      if (this.files.has(snapshot.fileUri)) {
        this.enqueue(snapshot.fileUri, { kind: 'remove' });
      }
      return;
    }
    this.present(snapshot.workspaceId);
    this.claim(snapshot.fileUri, snapshot.workspaceId);
    this.enqueue(snapshot.fileUri, { kind: 'snapshot', snapshot });
  }

  closed(notice: FileClosedNotice): void {
    if (this.disposed) {
      return;
    }
    const state = this.files.get(notice.fileUri);
    if (state === undefined || !state.open) {
      return;
    }
    // Unsaved edits are gone: the file returns to its disk version, unless it lives in a
    // skipped folder, which only an open document can be indexed from.
    if (notice.workspaceId === NO_WORKSPACE_ID) {
      this.enqueue(notice.fileUri, { kind: 'remove' });
      return;
    }
    const owner = this.claim(notice.fileUri, notice.workspaceId);
    const work: Work = isInSkippedFolder(owner, notice.fileUri)
      ? { kind: 'remove' }
      : { kind: 'disk', workspaceId: owner };
    this.enqueue(notice.fileUri, work);
  }

  // ---- From the watcher adapter: synchronous, never throw, record only ----

  /** One folder's initial or added scan. Its files are indexed after any live event. */
  folderScanned(
    workspaceId: string,
    uris: readonly string[],
    truncated: boolean,
  ): void {
    if (this.disposed || this.removedFolders.has(workspaceId)) {
      return; // a late result for a folder that has since been removed
    }
    this.present(workspaceId);
    this.pendingScans++;
    if (truncated) {
      this.truncatedFolders.add(workspaceId);
    } else {
      this.truncatedFolders.delete(workspaceId);
    }
    for (const uri of sorted(uris)) {
      this.report(uri, workspaceId);
      this.scan.push({ kind: 'file', workspaceId, uri });
    }
    this.scan.push({ kind: 'end' });
    this.kick();
  }

  /** A Java file appeared on disk (the adapter has already applied `files.exclude`). */
  fileCreated(workspaceId: string, uri: string): void {
    if (
      this.disposed ||
      this.removedFolders.has(workspaceId) ||
      this.files.get(uri)?.open === true
    ) {
      return;
    }
    this.report(uri, workspaceId);
    const owner = this.admit(workspaceId, uri);
    if (owner !== undefined) {
      this.enqueue(uri, { kind: 'disk', workspaceId: owner });
    }
  }

  /** A known Java file changed on disk. Ignored while it is open: the editor's text wins. */
  fileChanged(uri: string): void {
    const entry = this.entries.get(uri);
    if (this.disposed || entry === undefined || entry.source === 'open') {
      return;
    }
    if (this.files.get(uri)?.open === true) {
      return;
    }
    this.enqueue(uri, { kind: 'disk', workspaceId: entry.workspaceId });
  }

  /** A file, or a folder and everything under it, was deleted. Open documents stay until closed. */
  removed(uriOrFolderPrefix: string): void {
    if (this.disposed) {
      return;
    }
    for (const uri of [...this.knownUris()]) {
      if (
        isUnder(uriOrFolderPrefix, uri) &&
        this.files.get(uri)?.open !== true
      ) {
        this.enqueue(uri, { kind: 'remove' });
      }
    }
  }

  /**
   * A workspace folder was removed: every file from it leaves, open ones included, and so does
   * any work still queued or in flight for it (PR #26 review). Its scans and creations are
   * ignored until `folderAdded`, so a `findFiles` that finishes late can't bring it back, and
   * its files stop counting toward the file-count bound.
   */
  folderRemoved(workspaceId: string): void {
    if (this.disposed) {
      return;
    }
    this.removedFolders.add(workspaceId);
    this.truncatedFolders.delete(workspaceId);
    for (let i = this.scan.length - 1; i >= 0; i--) {
      const item = this.scan[i];
      if (item?.kind === 'file' && item.workspaceId === workspaceId) {
        this.scan.splice(i, 1);
      }
    }
    this.folders.delete(workspaceId);
    for (const [uri, folders] of this.reporters) {
      folders.delete(workspaceId);
      if (folders.size === 0) {
        this.reporters.delete(uri);
      }
    }
    // Only the files this folder owns; a nested folder that stays open keeps its own. A file
    // passes to the innermost remaining folder whose own discovery reported it, so that folder's
    // `files.exclude` and skip list both still apply (PR #26 review). An open file stays with the
    // innermost folder containing it, as open documents always do. Anything else leaves, counted
    // as excluded when a remaining folder contains it, and the removal bumps its generation, so a
    // read or parse already in flight is dropped.
    const owned = [...this.owners]
      .filter(([, owner]) => owner === workspaceId)
      .map(([uri]) => uri);
    for (const uri of owned) {
      const containing = this.innermost(uri, this.folders);
      const reporter = this.innermost(uri, this.reporters.get(uri) ?? []);
      if (this.files.get(uri)?.open === true && containing !== undefined) {
        this.transfer(uri, containing);
        continue;
      }
      if (reporter !== undefined && !isInSkippedFolder(reporter, uri)) {
        this.transfer(uri, reporter);
        continue;
      }
      this.admitted.delete(uri);
      this.skipped.delete(uri);
      this.enqueue(
        uri,
        containing === undefined
          ? { kind: 'remove' }
          : { kind: 'remove', excludedBy: containing },
      );
    }
  }

  /** A workspace folder was added (again): its scan and file creations are accepted from now on. */
  folderAdded(workspaceId: string): void {
    this.removedFolders.delete(workspaceId);
    this.present(workspaceId);
  }

  // ---- Read-only inspection ----

  resolutionOf(uri: string): ResolutionView | undefined {
    const resolutions = this.resolutions.get(uri);
    if (resolutions === undefined) {
      return undefined;
    }
    return Object.freeze({ uri, complete: this.complete(), resolutions });
  }

  /** The indexed metadata of one file (never its text); MFTC-21 reads `contentHash` from here. */
  entryOf(uri: string): IndexEntry | undefined {
    return this.entries.get(uri);
  }

  importersOf(uri: string): ImportersView {
    return Object.freeze({
      uri,
      complete: this.complete(),
      importers: this.importers.get(uri) ?? Object.freeze([]),
    });
  }

  status(): IndexStatus {
    const skipped: Record<SkipReason, number> = {
      excluded: 0,
      tooLarge: 0,
      fileLimit: 0,
      unreadable: 0,
    };
    for (const reason of this.skipped.values()) {
      skipped[reason]++;
    }
    return Object.freeze({
      complete: this.complete(),
      indexed: this.entries.size,
      open: this.openUris().length,
      skipped: Object.freeze(skipped),
      parses: this.parses,
    });
  }

  onDidChange(listener: (change: IndexChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Card 22: which open files an applied update may affect, for the scheduler to decide on.
   * Silent until the first scan has ended (clarification Q5). Returns the unsubscribe.
   */
  onDependencyChange(listener: (change: DependencyChange) => void): () => void {
    this.dependencyListeners.add(listener);
    return () => {
      this.dependencyListeners.delete(listener);
    };
  }

  /** Resolves once nothing is left to apply; tests await it instead of waiting on time. */
  settled(): Promise<void> {
    if (!this.draining && this.idle()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.pendingScans > 0) {
      this.abortedScan = true;
    }
    this.scan.length = 0;
    this.live.clear();
    this.listeners.clear();
    this.dependencyListeners.clear();
    this.releaseWaiters();
    this.endFirstScan();
    this.scanEndedListeners.clear();
  }

  /**
   * Card 21 (constitution XI): whether the first workspace scan has ended, complete, cut short by
   * a bound, or ended by disposal. Until then, one-hop resolutions may not be final.
   */
  firstScanEnded(): boolean {
    return this.scanEnded;
  }

  /** Called once, when the first scan ends. Returns the unsubscribe. */
  onFirstScanEnded(listener: () => void): () => void {
    this.scanEndedListeners.add(listener);
    return () => {
      this.scanEndedListeners.delete(listener);
    };
  }

  /** The watcher found no workspace folder, so there is no first scan to wait for. */
  noFolders(): void {
    this.endFirstScan();
  }

  private endFirstScan(): void {
    if (this.scanEnded) {
      return;
    }
    this.scanEnded = true;
    for (const listener of [...this.scanEndedListeners]) {
      try {
        listener();
      } catch {
        this.log(`${this.stamp()} index first-scan listener threw`);
      }
    }
  }

  // ---- Queue ----

  /** Only a snapshot means the document is open; a close, disk read or removal means it isn't. */
  private enqueue(uri: string, work: Work): void {
    const state = this.files.get(uri) ?? {
      generation: 0,
      open: false,
      pending: undefined,
    };
    state.generation++;
    state.pending = work;
    state.open = work.kind === 'snapshot';
    this.files.set(uri, state);
    this.live.add(uri);
    this.kick();
  }

  /** Disk discovery: the skip list and the file-count bound, counted per file. */
  /** Returns the file's owning folder when admitted, `undefined` when it was skipped. */
  private admit(workspaceId: string, uri: string): string | undefined {
    const owner = this.claim(uri, workspaceId);
    if (isInSkippedFolder(owner, uri)) {
      this.skipped.set(uri, 'excluded');
      return undefined;
    }
    if (!this.admitted.has(uri) && this.admitted.size >= this.maxFiles) {
      this.skipped.set(uri, 'fileLimit');
      return undefined;
    }
    this.admitted.add(uri);
    return owner;
  }

  /** Records `workspaceId` as the file's owner unless a folder nested inside it already is. */
  private claim(uri: string, workspaceId: string): string {
    const current = this.owners.get(uri);
    const owner =
      current !== undefined &&
      current.length > workspaceId.length &&
      isUnder(current, uri)
        ? current
        : workspaceId;
    this.owners.set(uri, owner);
    return owner;
  }

  private present(workspaceId: string): void {
    if (!this.removedFolders.has(workspaceId)) {
      this.folders.add(workspaceId);
    }
  }

  /** The innermost open folder among `candidates` that contains `uri`, if any. */
  private innermost(
    uri: string,
    candidates: Iterable<string>,
  ): string | undefined {
    let found: string | undefined;
    for (const folder of candidates) {
      if (
        this.folders.has(folder) &&
        isUnder(folder, uri) &&
        (found === undefined || folder.length > found.length)
      ) {
        found = folder;
      }
    }
    return found;
  }

  private report(uri: string, workspaceId: string): void {
    const folders = this.reporters.get(uri) ?? new Set<string>();
    folders.add(workspaceId);
    this.reporters.set(uri, folders);
  }

  /** Ownership changes without the text changing: no re-read and no parse. */
  private transfer(uri: string, owner: string): void {
    this.owners.set(uri, owner);
    this.syncOwner(uri);
  }

  /** Keeps an entry's workspace id equal to its file's owner. */
  private syncOwner(uri: string): void {
    const entry = this.entries.get(uri);
    const owner = this.owners.get(uri);
    if (
      entry !== undefined &&
      owner !== undefined &&
      entry.workspaceId !== owner
    ) {
      this.entries.set(uri, Object.freeze({ ...entry, workspaceId: owner }));
    }
  }

  /** A file left the index for good: forget everything recorded about it. */
  private forget(uri: string): void {
    this.admitted.delete(uri);
    this.skipped.delete(uri);
    this.owners.delete(uri);
    this.reporters.delete(uri);
  }

  private kick(): void {
    if (this.draining || this.disposed) {
      return;
    }
    this.draining = true;
    void Promise.resolve().then(() => this.drain());
  }

  private async drain(): Promise<void> {
    try {
      while (!this.disposed) {
        const uri = this.live.values().next();
        if (!uri.done) {
          this.live.delete(uri.value);
          await this.processLive(uri.value);
          continue;
        }
        const item = this.scan.shift();
        if (item === undefined) {
          break;
        }
        await this.processScan(item);
      }
    } finally {
      this.draining = false;
      if (this.idle() || this.disposed) {
        this.releaseWaiters();
      } else {
        this.kick();
      }
    }
  }

  private idle(): boolean {
    return this.live.size === 0 && this.scan.length === 0;
  }

  private releaseWaiters(): void {
    for (const resolve of this.waiters.splice(0)) {
      resolve();
    }
  }

  private async processScan(item: ScanItem): Promise<void> {
    if (item.kind === 'end') {
      this.pendingScans--;
      if (this.pendingScans === 0) {
        this.ready = true;
        this.endFirstScan();
        this.log(this.readyLine());
        // Files already open get their first line now; during the scan their answers were provisional.
        this.logSummaries();
      }
      return;
    }
    const state = this.files.get(item.uri);
    if (state?.open === true || state?.pending !== undefined) {
      return; // an open document or a newer live event wins
    }
    if (this.removedFolders.has(item.workspaceId)) {
      return;
    }
    const owner = this.admit(item.workspaceId, item.uri);
    if (owner === undefined) {
      return;
    }
    const fresh: FileState = state ?? {
      generation: 0,
      open: false,
      pending: undefined,
    };
    fresh.generation++;
    this.files.set(item.uri, fresh);
    await this.guarded(item.uri, () =>
      this.indexDisk(item.uri, owner, fresh.generation),
    );
  }

  private async processLive(uri: string): Promise<void> {
    const state = this.files.get(uri);
    const work = state?.pending;
    if (state === undefined || work === undefined) {
      return;
    }
    state.pending = undefined;
    const generation = state.generation;
    await this.guarded(uri, async () => {
      if (work.kind === 'remove') {
        this.forget(uri);
        this.files.delete(uri);
        if (work.excludedBy !== undefined) {
          this.owners.set(uri, work.excludedBy);
          this.skipped.set(uri, 'excluded');
        }
        this.apply(uri, undefined);
      } else if (work.kind === 'disk') {
        await this.indexDisk(uri, work.workspaceId, generation);
      } else {
        await this.indexOpen(work.snapshot, generation);
      }
    });
  }

  /** One bad file must never stop the drain or throw into an editor event. */
  private async guarded(uri: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch {
      this.log(`${this.stamp()} index update failed for ${uri}`);
    }
  }

  private current(uri: string, generation: number): boolean {
    return !this.disposed && this.files.get(uri)?.generation === generation;
  }

  private async indexOpen(
    snapshot: FileSnapshot,
    generation: number,
  ): Promise<void> {
    const uri = snapshot.fileUri;
    if (Buffer.byteLength(snapshot.content, 'utf8') > this.maxFileBytes) {
      this.skip(uri, 'tooLarge');
      return;
    }
    const contentHash = this.options.hash(snapshot.content);
    const previous = this.entries.get(uri);
    if (previous?.contentHash === contentHash && previous.source === 'open') {
      this.syncOwner(uri); // a repeat (save, activate) costs a hash, not a parse
      return;
    }
    const outline = await this.parse(snapshot.content);
    if (!this.current(uri, generation)) {
      return;
    }
    if (outline === undefined) {
      this.skip(uri, 'unreadable');
      return;
    }
    this.skipped.delete(uri);
    this.apply(
      uri,
      this.entryFrom(outline, previous, {
        uri,
        workspaceId: this.owners.get(uri) ?? snapshot.workspaceId,
        source: 'open',
        documentVersion: snapshot.version,
        contentHash,
      }),
      snapshot.observedAt,
    );
  }

  private async indexDisk(
    uri: string,
    workspaceId: string,
    generation: number,
  ): Promise<void> {
    const size = await this.options.reader.stat(uri);
    if (!this.current(uri, generation)) {
      return;
    }
    if (size === undefined) {
      this.forget(uri);
      this.apply(uri, undefined); // gone from disk
      return;
    }
    if (size > this.maxFileBytes) {
      this.skip(uri, 'tooLarge');
      return;
    }
    const text = await this.options.reader.read(uri);
    if (!this.current(uri, generation)) {
      return;
    }
    if (text === undefined) {
      this.skip(uri, 'unreadable');
      return;
    }
    const contentHash = this.options.hash(text);
    const previous = this.entries.get(uri);
    if (previous?.contentHash === contentHash && previous.source === 'disk') {
      this.syncOwner(uri); // unchanged text, but a nested folder may have claimed the file
      return;
    }
    const outline = await this.parse(text);
    if (!this.current(uri, generation)) {
      return;
    }
    if (outline === undefined) {
      this.skip(uri, 'unreadable');
      return;
    }
    this.skipped.delete(uri);
    this.apply(
      uri,
      this.entryFrom(outline, previous, {
        uri,
        workspaceId: this.owners.get(uri) ?? workspaceId,
        source: 'disk',
        documentVersion: null,
        contentHash,
      }),
    );
  }

  private async parse(text: string): Promise<Outline | undefined> {
    this.parses++;
    const outline = await this.options.outline(text);
    return outline.ok ? outline : undefined;
  }

  private skip(uri: string, reason: SkipReason): void {
    this.skipped.set(uri, reason);
    this.apply(uri, undefined);
  }

  /**
   * A clean parse replaces the entry. A parse with syntax errors is incomplete evidence: it adds
   * the complete imports and declarations it shows and removes nothing (constitution XI).
   */
  private entryFrom(
    outline: Outline,
    previous: IndexEntry | undefined,
    base: Pick<
      IndexEntry,
      'uri' | 'workspaceId' | 'source' | 'documentVersion' | 'contentHash'
    >,
  ): IndexEntry {
    const imports: IndexedImport[] = outline.imports
      .filter((i) => i.complete || !outline.hasSyntaxErrors)
      .map(({ kind, name, line }) => ({ kind, name, line }));
    const declarations: IndexedDeclaration[] = outline.declarations
      .filter((d) => d.complete || !outline.hasSyntaxErrors)
      .map(({ kind, name }) => ({ kind, name }));
    let packageName = outline.packageName;
    // Unsaved editor text is never evidence for the file on disk, so a close starts afresh.
    const evidence =
      previous?.source === 'open' && base.source === 'disk'
        ? undefined
        : previous;
    if (outline.hasSyntaxErrors && evidence !== undefined) {
      const seenImports = new Set(imports.map((i) => `${i.kind} ${i.name}`));
      for (const kept of evidence.imports) {
        if (!seenImports.has(`${kept.kind} ${kept.name}`)) {
          imports.push(kept);
        }
      }
      const seenDeclarations = new Set(declarations.map((d) => d.name));
      for (const kept of evidence.declarations) {
        if (!seenDeclarations.has(kept.name)) {
          declarations.push(kept);
        }
      }
      if (!outline.packageComplete) {
        packageName = evidence.packageName;
      }
    }
    return Object.freeze({
      ...base,
      packageName,
      declarations: Object.freeze(declarations),
      imports: Object.freeze(imports),
      hasSyntaxErrors: outline.hasSyntaxErrors,
    });
  }

  // ---- Applying an update ----

  /** `observedAt` is the snapshot's time for an open document; disk and removal work use now. */
  private apply(
    uri: string,
    next: IndexEntry | undefined,
    observedAt = this.options.now(),
  ): void {
    const previous = this.entries.get(uri);
    if (previous === undefined && next === undefined) {
      return;
    }
    // Card 22: the files that import it before the update, which a delete or rename removes.
    const contentChanged = previous?.contentHash !== next?.contentHash;
    const importersBefore = contentChanged
      ? (this.importers.get(uri) ?? [])
      : [];
    const tableChanged =
      this.declarationKey(previous) !== this.declarationKey(next);
    if (previous !== undefined) {
      this.untable(previous);
      this.entries.delete(uri);
    }
    if (next !== undefined) {
      this.entries.set(uri, next);
      this.retable(next);
    }
    const opened = this.files.get(uri)?.open === true;
    // A file still opening gains resolutions in whichever update re-resolves first; its own open
    // is the event that decides it, so only files already resolved count as affected here.
    const resolvedBefore = new Set(this.resolutions.keys());
    const resolutionsChanged =
      tableChanged || opened || this.resolutions.has(uri)
        ? this.reresolve()
        : [];
    this.reportDependents(uri, observedAt, [
      ...importersBefore,
      ...(contentChanged ? (this.importers.get(uri) ?? []) : []),
      ...resolutionsChanged.filter((other) => resolvedBefore.has(other)),
    ]);
  }

  /** Card 22: open files other than `uri` only; nothing before the first scan has ended. */
  private reportDependents(
    uri: string,
    observedAt: number,
    candidates: readonly string[],
  ): void {
    if (
      this.disposed ||
      !this.scanEnded ||
      this.dependencyListeners.size === 0
    ) {
      return;
    }
    const dependents = sorted(
      new Set(
        candidates.filter(
          (other) => other !== uri && this.files.get(other)?.open === true,
        ),
      ),
    );
    if (dependents.length === 0) {
      return;
    }
    const change: DependencyChange = Object.freeze({
      changed: uri,
      observedAt,
      dependents: Object.freeze(dependents),
    });
    for (const listener of [...this.dependencyListeners]) {
      try {
        listener(change);
      } catch {
        this.log(`${this.stamp()} index dependency listener threw`);
      }
    }
  }

  private declarationKey(entry: IndexEntry | undefined): string {
    if (entry === undefined) {
      return '';
    }
    return `${entry.packageName ?? ''}|${entry.declarations.map((d) => d.name).join(',')}`;
  }

  private retable(entry: IndexEntry): void {
    if (entry.packageName !== null) {
      this.packages.set(
        entry.packageName,
        (this.packages.get(entry.packageName) ?? 0) + 1,
      );
    }
    for (const declaration of entry.declarations) {
      const fqn = fqnOf(entry.packageName, declaration.name);
      if (fqn !== null) {
        this.byName.set(fqn, [...(this.byName.get(fqn) ?? []), entry.uri]);
      }
    }
  }

  private untable(entry: IndexEntry): void {
    if (entry.packageName !== null) {
      const count = (this.packages.get(entry.packageName) ?? 1) - 1;
      if (count > 0) {
        this.packages.set(entry.packageName, count);
      } else {
        this.packages.delete(entry.packageName);
      }
    }
    for (const declaration of entry.declarations) {
      const fqn = fqnOf(entry.packageName, declaration.name);
      if (fqn === null) {
        continue;
      }
      const uris = [...(this.byName.get(fqn) ?? [])];
      const at = uris.indexOf(entry.uri);
      if (at >= 0) {
        uris.splice(at, 1);
      }
      if (uris.length > 0) {
        this.byName.set(fqn, uris);
      } else {
        this.byName.delete(fqn);
      }
    }
  }

  /**
   * Open files are few and lookups are O(1), so every open file is re-resolved (research R6).
   * Returns the URIs whose resolutions changed (card 22).
   */
  private reresolve(): readonly string[] {
    const next = new Map<string, readonly Resolution[]>();
    for (const uri of this.openUris()) {
      const entry = this.entries.get(uri);
      if (entry !== undefined) {
        next.set(uri, resolveImports(uri, entry.imports, this.table));
      }
    }
    const resolutionsChanged = sorted(
      new Set([...this.resolutions.keys(), ...next.keys()]),
    ).filter(
      (uri) => !sameResolutions(this.resolutions.get(uri), next.get(uri)),
    );
    if (resolutionsChanged.length === 0) {
      return resolutionsChanged;
    }
    const collected = new Map<string, Set<string>>();
    for (const [uri, resolutions] of next) {
      for (const r of resolutions) {
        if (r.outcome === 'resolved' && r.target !== null) {
          const set = collected.get(r.target) ?? new Set<string>();
          set.add(uri);
          collected.set(r.target, set);
        }
      }
    }
    const importers = new Map<string, readonly string[]>();
    for (const [target, set] of collected) {
      importers.set(target, Object.freeze(sorted(set)));
    }
    const importersChanged = sorted(
      new Set([...this.importers.keys(), ...importers.keys()]),
    ).filter(
      (uri) =>
        JSON.stringify(this.importers.get(uri)) !==
        JSON.stringify(importers.get(uri)),
    );
    this.resolutions = next;
    this.importers = importers;
    if (this.ready) {
      this.logSummaries();
    }
    this.emit({
      resolutionsChanged: Object.freeze(resolutionsChanged),
      importersChanged: Object.freeze(importersChanged),
    });
    return resolutionsChanged;
  }

  private emit(change: IndexChange): void {
    const frozen = Object.freeze(change);
    for (const listener of [...this.listeners]) {
      try {
        listener(frozen);
      } catch {
        this.log(`${this.stamp()} index change listener threw`);
      }
    }
  }

  // ---- State helpers ----

  private complete(): boolean {
    return (
      this.ready &&
      this.pendingScans === 0 &&
      // Derived from live state, so a removed folder's truncated scan or skipped files stop
      // counting as soon as it goes.
      this.truncatedFolders.size === 0 &&
      ![...this.skipped.values()].includes('fileLimit') &&
      !this.abortedScan
    );
  }

  private openUris(): string[] {
    return sorted(
      [...this.files]
        .filter(([uri, state]) => state.open && this.entries.has(uri))
        .map(([uri]) => uri),
    );
  }

  private *knownUris(): Iterable<string> {
    const seen = new Set<string>();
    // Skipped files have no state or entry, but a delete must still clear their records.
    for (const uri of [
      ...this.entries.keys(),
      ...this.files.keys(),
      ...this.skipped.keys(),
      ...this.admitted,
    ]) {
      if (!seen.has(uri)) {
        seen.add(uri);
        yield uri;
      }
    }
  }

  // ---- Logging: URIs, counts and reason kinds only (constitution VI) ----

  private stamp(): string {
    return new Date(this.options.now()).toISOString();
  }

  private log(line: string): void {
    this.options.log(line);
  }

  private readyLine(): string {
    const { indexed, open, skipped } = this.status();
    return (
      `${this.stamp()} index ready: ${indexed} files, skipped excluded=${skipped.excluded}` +
      ` too-large=${skipped.tooLarge} file-limit=${skipped.fileLimit}` +
      ` unreadable=${skipped.unreadable}, ${open} open${this.complete() ? '' : ' incomplete'}`
    );
  }

  /** One line per open file whose counts per outcome changed since its last line. */
  private logSummaries(): void {
    for (const uri of [...this.summaries.keys()]) {
      if (!this.resolutions.has(uri)) {
        this.summaries.delete(uri);
      }
    }
    for (const [uri, resolutions] of this.resolutions) {
      const counts = new Map<string, number>();
      for (const r of resolutions) {
        counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1);
      }
      const reasons = REASON_KINDS.filter((k) => (counts.get(k) ?? 0) > 0)
        .map((k) => `, ${k}=${counts.get(k) ?? 0}`)
        .join('');
      const summary = `${counts.get('resolved') ?? 0} resolved${reasons}`;
      if (this.summaries.get(uri) !== summary) {
        this.summaries.set(uri, summary);
        this.log(`${this.stamp()} index ${uri}: ${summary}`);
      }
    }
  }
}
