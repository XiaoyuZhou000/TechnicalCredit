import * as fs from 'fs';
import * as path from 'path';

import {
  assembleBackground,
  type BackgroundAssembly,
  type BackgroundDeps,
} from '@/background/assembly';
import { sha256Hex } from '@/background/cache/resultCache';
import type { DetectorMode } from '@/background/detector/backgroundDetector';
import { DEFAULT_MOCK_VERSION } from '@/background/detector/mockDetector';
import { fanOutSink } from '@/background/events/fanOutSink';
import {
  FileEventHandler,
  type MonitoredDocument,
  type SnapshotSink,
} from '@/background/events/fileEvents';
import { WorkspaceIndex } from '@/background/imports/workspaceIndex';
import { MemoryQuotaStore } from '@/background/live/quotaStore';
import type { Suggestion } from '@/background/suggestions/suggestionStore';
import type { ContextLimits } from '@/context/dependencyContext/limits';
import type { AnalysisScope } from '@/context/dependencyContext/types';
import { extractOutline } from '@/context/javaParser';
import { DocumentHashes } from '@/comment/documentHashes';
import {
  lineAfterRemoving,
  PendingPreviews,
  previewIntact,
  type PendingItem,
  type TextChange,
} from '@/comment/pendingPreviews';
import {
  createFakeTimers,
  type FakeTimers,
} from '@/test/background/fakeTimers';
import {
  createMemoryCacheStore,
  type MemoryCacheStore,
} from '@/test/background/memoryCacheStore';
import {
  memoryDisk,
  ROOT,
  ROOT2,
  type MemoryDisk,
} from '@/test/background/memoryWorkspace';
import {
  createFakeClaude,
  type FakeClaude,
  type Script,
} from '@/test/detection/fakeClaude';

/**
 * Card 18 (BA-18): the end-to-end harness. It runs the production object graph
 * (`assembleBackground`, as the composition root does) with only external boundaries faked:
 * - the Claude client (`fakeClaude`)
 * - the clock (`fakeTimers`)
 * - the cache storage (`memoryCacheStore`)
 * - the usage record (`MemoryQuotaStore`)
 * - the ADR reader (a fixed empty list)
 * - the editor, below
 * See ARCHITECTURE.md, "Verification (card 18)".
 *
 * MFTC-24 adds the `oneHop` option: a real card 19 index over an in-memory disk, fed through the
 * production `fanOutSink` as the composition root feeds it (see `RECREATED_WIRING`), and the
 * workspace file reader and file-system events as further faked boundaries.
 */

export const W = 'file:///w';

/** The workspace folder a URI belongs to: `ROOT2` by prefix, else `W` (which is `ROOT`). */
export function rootOf(uri: string): string {
  return uri.startsWith(`${ROOT2}/`) ? ROOT2 : W;
}

/**
 * MFTC-24: the one-hop wiring `backgroundAgent.ts` builds, which imports `vscode` and so can't
 * run here. The harness rebuilds it; each piece is proven by the tests listed.
 */
export const RECREATED_WIRING = [
  {
    wiring:
      'src/background/backgroundAgent.ts: new WorkspaceIndex({ reader, outline: extractOutline, hash: sha256Hex, now, log })',
    provenBy: [
      'src/test/background/workspaceIndex.test.ts',
      'src/test/background/indexUpdates.test.ts',
    ],
  },
  {
    wiring:
      'src/background/backgroundAgent.ts: startFileEventMonitor(fanOutSink([scheduler, importIndex], …))',
    provenBy: ['src/test/background/fanOutSink.test.ts'],
  },
  {
    wiring:
      'src/background/imports/workspaceWatcher.ts: createTextReader (an open document’s text, else the disk’s) and the watcher’s fileCreated, fileChanged and removed calls',
    provenBy: [
      'src/test/background/indexUpdates.test.ts',
      'src/test/background/workspaceIndexDependencyChange.test.ts',
    ],
  },
] as const;

/** VS Code adapters the fake editor stands in for, and the tests that prove what they delegate to. */
export const FAKED_INTERNAL_MODULES = [
  {
    module: 'src/comment/pendingAnnotation.ts (PendingAnnotation)',
    provenBy: [
      'src/test/comment/pendingPreviews.test.ts',
      'src/test/background/suggestionFlow.test.ts',
    ],
  },
  {
    module: 'src/comment/suggestionLens.ts (SuggestionLens)',
    provenBy: [
      'src/test/comment/documentHashes.test.ts',
      'src/test/background/suggestionStore.test.ts',
    ],
  },
] as const;

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'e2e');

/** A Java fixture's text, read from `src/test/background/fixtures/e2e/`. */
export function fixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
}

/** Just enough of a `vscode.TextDocument` for the event handler and the labeling flow. */
export class E2EDoc implements MonitoredDocument {
  version = 1;
  readonly uri: { readonly scheme: string; toString(): string };
  readonly fileUri: string;

  constructor(
    readonly name: string,
    private text: string,
    readonly languageId = 'java',
    /** MFTC-24: the workspace folder, for multi-root one-hop tests. */
    readonly root = W,
  ) {
    this.fileUri = `${root}/${name}`;
    const uri = this.fileUri;
    this.uri = { scheme: 'file', toString: () => uri };
  }

  getText(): string {
    return this.text;
  }

  lines(): string[] {
    return this.text.split('\n');
  }

  setText(text: string): void {
    this.text = text;
    this.version++;
  }
}

export interface E2EOptions {
  readonly mode?: DetectorMode;
  readonly script?: Script;
  readonly cacheStore?: MemoryCacheStore;
  readonly quotaStore?: MemoryQuotaStore;
  readonly clock?: FakeTimers;
  readonly credential?: boolean;
  readonly liveEnabled?: boolean;
  /** Card 20: one-hop context; absent, as in every card 18 test, analyses are single-file. */
  readonly context?: BackgroundDeps['context'];
  /** MFTC-24: a real index over an in-memory workspace; see `startOneHopE2E`. Not with `context`. */
  readonly oneHop?: OneHopOptions;
}

export interface OneHopOptions {
  /** URI → text; a URI under `ROOT2` belongs to that folder, anything else to `ROOT`. */
  readonly files: Readonly<Record<string, string>>;
  /** Default `oneHopImports`. */
  readonly scope?: AnalysisScope;
  /** Hold the initial scan until `hop.finishScan()`. */
  readonly holdScan?: boolean;
  readonly limits?: ContextLimits;
}

/** What a session keeps across `restart()`, as a window reload keeps the disk. */
interface Carried {
  readonly disk?: MemoryDisk;
  readonly expected?: Map<string, string>;
}

/** Lets every pending promise chain run. */
export function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** A few rounds, for work that awaits more than once (type keys, the usage record). */
export async function flush(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await settle();
  }
}

/**
 * The one change an editor reports for replacing `before` with `after`: the lines between their
 * common first and last lines, as whole lines.
 */
export function lineChange(before: string, after: string): TextChange {
  const a = before.split('\n');
  const b = after.split('\n');
  let first = 0;
  while (first < a.length && first < b.length && a[first] === b[first]) {
    first++;
  }
  let last = 0;
  while (
    last < a.length - first &&
    last < b.length - first &&
    a[a.length - 1 - last] === b[b.length - 1 - last]
  ) {
    last++;
  }
  return {
    startLine: first,
    startCharacter: 0,
    endLine: a.length - last,
    endCharacter: 0,
    text: b
      .slice(first, b.length - last)
      .map((text) => `${text}\n`)
      .join(''),
  };
}

export type E2E = ReturnType<typeof startE2E>;

/** The file a prompt analyses: its first `File:` line (summaries' paths come later). */
function promptTarget(user: string): string | undefined {
  return /^File: (.*)$/m.exec(user)?.[1];
}

const fileNameOf = (fileUri: string): string =>
  fileUri.replace(/^file:\/\//, '');

/**
 * One extension session over the given stores; `restart()` starts another over the same ones.
 * `carried` is for one-hop restarts only (`restartOneHop`).
 */
export function startE2E(options: E2EOptions = {}, carried: Carried = {}) {
  const clock = options.clock ?? createFakeTimers();
  const cacheStore = options.cacheStore ?? createMemoryCacheStore();
  const quotaStore = options.quotaStore ?? new MemoryQuotaStore();
  const claude: FakeClaude = createFakeClaude(options.script ?? {});
  const logs: string[] = [];
  const errors: unknown[] = [];
  let credential = options.credential ?? true;
  let liveEnabled = options.liveEnabled ?? true;
  const docs = new Map<string, E2EDoc>();

  // MFTC-24: the one-hop wiring of `backgroundAgent.ts` (RECREATED_WIRING), over an in-memory disk.
  const hopOptions = options.oneHop;
  if (hopOptions !== undefined && options.context !== undefined) {
    throw new Error('startE2E: pass context or oneHop, not both');
  }
  const disk =
    hopOptions === undefined
      ? undefined
      : (carried.disk ?? memoryDisk({ ...hopOptions.files }));
  /** The text each disk file should have: only a test's own disk writes change it. */
  const expected =
    carried.expected ?? new Map(Object.entries(hopOptions?.files ?? {}));
  let scope: AnalysisScope = hopOptions?.scope ?? 'oneHopImports';
  const contextReads = new Map<string, number>();
  const index =
    disk === undefined
      ? undefined
      : new WorkspaceIndex({
          reader: disk,
          outline: extractOutline,
          hash: sha256Hex,
          now: () => clock.now(),
          log: (line) => logs.push(line),
        });
  /** As `createTextReader`: an open document's latest text, else the disk's. */
  const readText = (uri: string): Promise<string | undefined> => {
    contextReads.set(uri, (contextReads.get(uri) ?? 0) + 1);
    const open = docs.get(uri);
    if (open !== undefined) {
      return Promise.resolve(open.getText());
    }
    return disk === undefined ? Promise.resolve(undefined) : disk.read(uri);
  };
  const context: BackgroundDeps['context'] =
    index === undefined
      ? options.context
      : {
          index,
          readText,
          scope: () => scope,
          ...(hopOptions?.limits !== undefined && {
            limits: hopOptions.limits,
          }),
        };

  const assembly: BackgroundAssembly = assembleBackground({
    clock,
    monotonicNow: () => clock.now(),
    log: (line) => logs.push(line),
    cacheStore,
    quotaStore,
    windowId: 'e2e-window',
    liveEnabled: () => liveEnabled,
    trusted: () => true,
    credentialPresent: () => credential,
    client: claude.client,
    adrsFor: () => [],
    fileNameOf,
    mode: options.mode ?? 'real',
    mockVersion: DEFAULT_MOCK_VERSION,
    workspaceIdOf: rootOf,
    ...(context !== undefined && { context }),
  });

  // As the composition root: the scheduler receives every event first, and an index error
  // can't keep one from it.
  const sink: SnapshotSink =
    index === undefined
      ? assembly.scheduler
      : fanOutSink([assembly.scheduler, index], (error) => errors.push(error));
  const events = new FileEventHandler<E2EDoc>({
    sink,
    now: () => clock.now(),
    workspaceIdOf: (doc) => rootOf(doc.fileUri),
    onSinkError: (error) => errors.push(error),
  });

  /** As the watcher's initial scan: each folder with files, and always `ROOT`. */
  const scan = async (): Promise<void> => {
    if (disk === undefined || index === undefined) {
      return;
    }
    for (const root of [ROOT, ROOT2]) {
      const uris = [...disk.files.keys()].filter((uri) =>
        uri.startsWith(`${root}/`),
      );
      if (uris.length > 0 || root === ROOT) {
        index.folderScanned(root, uris, false);
      }
    }
    await index.settled();
  };
  const ready = hopOptions?.holdScan === true ? Promise.resolve() : scan();

  let nextId = 0;
  const previews = new PendingPreviews(() => `preview-${++nextId}`);
  previews.onPending(assembly.labeling.pendingChanged);
  previews.onResolved(assembly.labeling.resolved);
  const hashes = new DocumentHashes(sha256Hex);

  /** Replaces a document's text as the editor would, reporting it everywhere it goes. */
  const write = (doc: E2EDoc, text: string): void => {
    const change = lineChange(doc.getText(), text);
    doc.setText(text);
    events.changed(doc, 1);
    previews.applyChanges(doc.fileUri, [change]);
  };

  const deleteItems = (doc: E2EDoc, items: readonly PendingItem[]) => {
    const intact = items.filter((item) => previewIntact(doc.lines(), item));
    for (const item of [...intact].sort((a, b) => b.start - a.start)) {
      const lines = doc.lines();
      lines.splice(item.start, item.end - item.start + 1);
      write(doc, lines.join('\n'));
    }
    return intact;
  };

  /** As `PendingAnnotation.previewAll` does: held from the first deletion to the registration. */
  const previewAll = (doc: E2EDoc, texts: string[], insertLine: number) => {
    previews.beginReplace(doc.fileUri);
    try {
      previews.verify(doc.fileUri, doc.lines());
      const replaced = previews.dismissFile(doc.fileUri, 'replaced');
      const line = lineAfterRemoving(deleteItems(doc, replaced), insertLine);
      const lines = doc.lines();
      const inserted = texts.flatMap((t) => t.split('\n'));
      write(
        doc,
        [...lines.slice(0, line), ...inserted, ...lines.slice(line)].join('\n'),
      );
      let start = line;
      const ranges = texts.map((t) => {
        const own = t.split('\n');
        const range = { start, end: start + own.length - 1, lines: own };
        start += own.length;
        return range;
      });
      const ids = previews.add(doc.fileUri, ranges);
      previews.verify(doc.fileUri, doc.lines());
      return Promise.resolve(ids);
    } finally {
      previews.endReplace(doc.fileUri);
    }
  };

  const tick = async (ms: number): Promise<void> => {
    for (let left = ms; left > 0; left -= 100) {
      clock.advance(Math.min(100, left));
      await flush(5);
    }
  };

  /** Opens a document, or re-reports an open one; `text` must match an open document's text. */
  const openDoc = (name: string, text?: string, root = W): E2EDoc => {
    const uri = `${root}/${name}`;
    const open = docs.get(uri);
    if (open !== undefined && text !== undefined && text !== open.getText()) {
      throw new Error(
        `${name} is already open with other text: close it first, or edit it`,
      );
    }
    const doc =
      open ??
      new E2EDoc(
        name,
        text ?? disk?.files.get(uri) ?? fixture(name),
        'java',
        root,
      );
    docs.set(uri, doc);
    events.opened(doc);
    return doc;
  };

  const closeDoc = (doc: E2EDoc): void => {
    events.closed(doc);
    previews.dismissFile(doc.fileUri, 'invalidated');
    assembly.suggestions.fileClosed(doc.fileUri);
    hashes.forget(doc.fileUri);
    docs.delete(doc.fileUri);
  };

  const visible = (doc: E2EDoc): readonly Suggestion[] =>
    assembly.suggestions.suggestionsFor({
      fileUri: doc.fileUri,
      contentHash: hashes.hashOf(doc.fileUri, doc.version, () => doc.getText()),
      detectorVersion: assembly.detector.version,
      lineCount: doc.lines().length,
    });

  const shutdown = (): void => {
    events.stop();
    assembly.dispose();
    index?.dispose();
  };

  /** As the watcher reports a file created on disk. */
  const createFile = async (uri: string, text: string): Promise<void> => {
    if (disk === undefined || index === undefined) {
      return;
    }
    disk.files.set(uri, text);
    expected.set(uri, text);
    index.fileCreated(rootOf(uri), uri);
    await index.settled();
  };

  /** As the watcher reports a file deleted on disk. */
  const deleteFile = async (uri: string): Promise<void> => {
    if (disk === undefined || index === undefined) {
      return;
    }
    disk.files.delete(uri);
    expected.delete(uri);
    index.removed(uri);
    await index.settled();
  };

  /** MFTC-24: the disk, the index and the scope, present only with `oneHop`. */
  const hop =
    disk === undefined || index === undefined || hopOptions === undefined
      ? undefined
      : {
          index,
          disk,
          /** Settles once the initial scan has ended (at once with `holdScan`). */
          ready,
          /** Ends a scan held by `holdScan`. */
          finishScan: scan,
          /** A save from another editor or a branch switch, as the watcher reports it. */
          async write(uri: string, text: string): Promise<void> {
            disk.files.set(uri, text);
            expected.set(uri, text);
            index.fileChanged(uri);
            await index.settled();
          },
          create: createFile,
          delete: deleteFile,
          /**
           * A delete then a create, as VS Code reports a rename. An open document is closed and
           * opened again under its new name, which is returned.
           */
          async rename(from: string, to: string): Promise<E2EDoc | undefined> {
            const text = disk.files.get(from);
            if (text === undefined) {
              throw new Error(`rename: ${from} is not on disk`);
            }
            const wasOpen = docs.get(from);
            if (wasOpen !== undefined) {
              closeDoc(wasOpen);
            }
            await deleteFile(from);
            await createFile(to, text);
            if (wasOpen === undefined) {
              return undefined;
            }
            const root = rootOf(to);
            const reopened = openDoc(to.slice(root.length + 1), text, root);
            // The index learns of the open asynchronously; it lists open importers only.
            await index.settled();
            return reopened;
          },
          unreadable(uri: string): void {
            disk.unreadable.add(uri);
          },
          /** What one-hop context reads: an open document's text, else the disk's. Counted. */
          readText,
          /** How many times one-hop context read this URI. */
          readCount: (uri: string): number => contextReads.get(uri) ?? 0,
          setScope(next: AnalysisScope): void {
            scope = next;
            assembly.contextChanged();
          },
          /**
           * Imported files stay context (FR-013): nothing scheduled, cached, suggested, previewed,
           * edited or sent to Claude as a target for them, unless they are open in their own
           * right; and `target`'s hints lie inside it.
           */
          expectContextOnly(uris: readonly string[], target?: E2EDoc): void {
            for (const uri of uris) {
              const isOpen = docs.has(uri);
              expect(previews.itemsFor(uri)).toEqual([]);
              expect(disk.files.get(uri)).toBe(expected.get(uri));
              if (isOpen) {
                continue;
              }
              expect(assembly.scheduler.fileState(rootOf(uri), uri)).toBe(
                undefined,
              );
              expect(
                cacheStore
                  .keys()
                  .filter((key) => key.includes(JSON.stringify(uri))),
              ).toEqual([]);
              const text = disk.files.get(uri);
              if (text !== undefined) {
                expect(
                  assembly.suggestions.suggestionsFor({
                    fileUri: uri,
                    contentHash: sha256Hex(text),
                    detectorVersion: assembly.detector.version,
                    lineCount: text.split('\n').length,
                  }),
                ).toEqual([]);
              }
              expect(
                claude.calls.filter(
                  (call) => promptTarget(call.user) === fileNameOf(uri),
                ),
              ).toEqual([]);
            }
            if (target !== undefined) {
              for (const suggestion of visible(target)) {
                expect(suggestion.line).toBeLessThan(target.lines().length);
              }
            }
          },
          /** What `restartOneHop` needs to start the next session: the options and the disk. */
          carry: (): {
            readonly options: E2EOptions & { readonly oneHop: OneHopOptions };
            readonly carried: Carried;
          } => ({
            options: { ...options, oneHop: { ...hopOptions, scope } },
            carried: { disk, expected },
          }),
        };

  return {
    clock,
    cacheStore,
    quotaStore,
    claude,
    logs,
    errors,
    assembly,
    events,
    previews,
    /** Detector requests that analysed: started minus skipped. */
    analyses: (): number => {
      const stats = assembly.scheduler.stats();
      return stats.started - stats.skipped;
    },
    started: (): number => assembly.scheduler.stats().started,
    setCredential: (present: boolean): void => {
      credential = present;
      assembly.live.changed();
    },
    setLiveEnabled: (enabled: boolean): void => {
      liveEnabled = enabled;
      assembly.live.changed();
    },
    open: openDoc,
    edit: write,
    save: (doc: E2EDoc): void => events.saved(doc),
    close: closeDoc,
    /** Whether the cache holds a result for the document's current text and detector version. */
    cached(doc: E2EDoc): boolean {
      return assembly.cache.lookup(
        {
          workspaceId: W,
          fileUri: doc.fileUri,
          contentHash: sha256Hex(doc.getText()),
          detectorId: assembly.detector.id,
          detectorVersion: assembly.detector.version,
        },
        { recheck: true },
      ).hit;
    },
    /** The file's latest detector outcome or cache answer, as the status page shows it. */
    latest(doc: E2EDoc) {
      return assembly.scheduler
        .files()
        .find((file) => file.fileUri === doc.fileUri)?.latest;
    },
    /** What the hint layer would draw for the document now. */
    visible,
    /** A click on the hint at `line`: the presenter re-checks, then previews through the model. */
    click(doc: E2EDoc, line: number): Promise<'previewed' | 'stale'> {
      const lines = doc.lines();
      return assembly.presenter.preview(
        {
          fileUri: doc.fileUri,
          text: doc.getText(),
          lineCount: lines.length,
          lineText: (n) => lines[n] ?? '',
        },
        line,
        { previewAll: (texts, at) => previewAll(doc, texts, at) },
      );
    },
    pendingIds: (doc: E2EDoc): string[] =>
      previews.itemsFor(doc.fileUri).map((item) => item.id),
    accept(doc: E2EDoc, id: string): void {
      previews.verify(doc.fileUri, doc.lines());
      previews.accept(id);
    },
    dismiss(doc: E2EDoc, id: string): void {
      previews.verify(doc.fileUri, doc.lines());
      const dismissed = previews.dismiss(id);
      if (dismissed !== undefined) {
        deleteItems(doc, [dismissed.item]);
      }
    },
    tick,
    /** Advances to absolute fake time `t`. */
    until: (t: number): Promise<void> => tick(t - clock.now()),
    shutdown,
    hop,
    /** A new extension session over the same stores and clock, as after a window reload. */
    restart(
      next: Omit<E2EOptions, 'cacheStore' | 'quotaStore' | 'clock'> = {},
    ) {
      if (hop !== undefined) {
        throw new Error(
          'restart: a one-hop session restarts with restartOneHop()',
        );
      }
      events.stop();
      assembly.dispose();
      return startE2E({
        mode: options.mode,
        script: options.script,
        credential: options.credential,
        liveEnabled: options.liveEnabled,
        ...next,
        cacheStore,
        quotaStore,
        clock,
      });
    },
  };
}

export type OneHopSession = NonNullable<E2E['hop']>;
export type OneHopE2E = E2E & { readonly hop: OneHopSession };

/**
 * MFTC-24: a session with the one-hop wiring, returned once the index's initial scan has ended
 * (or at once with `holdScan`).
 */
export async function startOneHopE2E(
  options: E2EOptions & { readonly oneHop: OneHopOptions },
  carried: Carried = {},
): Promise<OneHopE2E> {
  const e2e = startE2E(options, carried);
  const { hop } = e2e;
  if (hop === undefined) {
    throw new Error('startOneHopE2E: no one-hop session was built');
  }
  await hop.ready;
  return { ...e2e, hop };
}

/**
 * MFTC-24: a window reload of a one-hop session, over the same disk, stores and clock: a new
 * index, scanned again, and a new assembly. `next` may change the script, mode or scan hold.
 */
export function restartOneHop(
  e2e: OneHopE2E,
  next: Omit<E2EOptions, 'cacheStore' | 'quotaStore' | 'clock' | 'oneHop'> & {
    readonly oneHop?: Partial<OneHopOptions>;
  } = {},
): Promise<OneHopE2E> {
  const { options, carried } = e2e.hop.carry();
  e2e.shutdown();
  return startOneHopE2E(
    {
      ...options,
      ...next,
      oneHop: { ...options.oneHop, ...next.oneHop },
      cacheStore: e2e.cacheStore,
      quotaStore: e2e.quotaStore,
      clock: e2e.clock,
    },
    carried,
  );
}
