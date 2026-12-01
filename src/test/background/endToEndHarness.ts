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
import {
  FileEventHandler,
  type MonitoredDocument,
} from '@/background/events/fileEvents';
import { MemoryQuotaStore } from '@/background/live/quotaStore';
import type { Suggestion } from '@/background/suggestions/suggestionStore';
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
 */

export const W = 'file:///w';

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
  ) {
    this.fileUri = `${W}/${name}`;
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

/** One extension session over the given stores; `restart()` starts another over the same ones. */
export function startE2E(options: E2EOptions = {}) {
  const clock = options.clock ?? createFakeTimers();
  const cacheStore = options.cacheStore ?? createMemoryCacheStore();
  const quotaStore = options.quotaStore ?? new MemoryQuotaStore();
  const claude: FakeClaude = createFakeClaude(options.script ?? {});
  const logs: string[] = [];
  const errors: unknown[] = [];
  let credential = options.credential ?? true;
  let liveEnabled = options.liveEnabled ?? true;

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
    fileNameOf: (fileUri) => fileUri.replace(/^file:\/\//, ''),
    mode: options.mode ?? 'real',
    mockVersion: DEFAULT_MOCK_VERSION,
    workspaceIdOf: () => W,
    ...(options.context !== undefined && { context: options.context }),
  });

  const events = new FileEventHandler<E2EDoc>({
    sink: assembly.scheduler,
    now: () => clock.now(),
    workspaceIdOf: () => W,
    onSinkError: (error) => errors.push(error),
  });

  let nextId = 0;
  const previews = new PendingPreviews(() => `preview-${++nextId}`);
  previews.onPending(assembly.labeling.pendingChanged);
  previews.onResolved(assembly.labeling.resolved);
  const hashes = new DocumentHashes(sha256Hex);
  const docs = new Map<string, E2EDoc>();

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
    /** Opens a document, or re-reports an open one; `text` must match an open document's text. */
    open(name: string, text?: string): E2EDoc {
      const open = docs.get(name);
      if (open !== undefined && text !== undefined && text !== open.getText()) {
        throw new Error(
          `${name} is already open with other text: close it first, or edit it`,
        );
      }
      const doc = open ?? new E2EDoc(name, text ?? fixture(name));
      docs.set(name, doc);
      events.opened(doc);
      return doc;
    },
    edit: write,
    save: (doc: E2EDoc): void => events.saved(doc),
    close(doc: E2EDoc): void {
      events.closed(doc);
      previews.dismissFile(doc.fileUri, 'invalidated');
      assembly.suggestions.fileClosed(doc.fileUri);
      hashes.forget(doc.fileUri);
      docs.delete(doc.name);
    },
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
    visible(doc: E2EDoc): readonly Suggestion[] {
      return assembly.suggestions.suggestionsFor({
        fileUri: doc.fileUri,
        contentHash: hashes.hashOf(doc.fileUri, doc.version, () =>
          doc.getText(),
        ),
        detectorVersion: assembly.detector.version,
        lineCount: doc.lines().length,
      });
    },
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
    shutdown(): void {
      events.stop();
      assembly.dispose();
    },
    /** A new extension session over the same stores and clock, as after a window reload. */
    restart(
      next: Omit<E2EOptions, 'cacheStore' | 'quotaStore' | 'clock'> = {},
    ) {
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
