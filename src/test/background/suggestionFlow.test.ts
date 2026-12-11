import { ResultCache, sha256Hex } from '@/background/cache/resultCache';
import {
  failureFromAbort,
  type Detector,
  type DetectorFinding,
  type DetectorInput,
  type DetectorResult,
} from '@/background/detector/detector';
import type { FileSnapshot } from '@/background/events/fileEvents';
import { Scheduler } from '@/background/scheduler/scheduler';
import {
  hintTitle,
  SuggestionPresenter,
} from '@/background/suggestions/suggestionPresenter';
import {
  SuggestionStore,
  type SuggestionQuery,
  type TypeKeys,
} from '@/background/suggestions/suggestionStore';
import { typeKeysFor } from '@/background/suggestions/typeKeys';
import type { CacheStore } from '@/background/cache/resultCache';
import {
  formatTCComment,
  MOCK_SUGGESTION_COMMENT,
} from '@/comment/formatComment';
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
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';
import { initParser } from '@/test/context/parserSetup';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 17 end to end, offline: scheduler → delivery → suggestion store, as the editor would read
 * it. See ARCHITECTURE.md, "Background suggestions (card 17)".
 */

const W = 'file:///w';
const A_URI = `${W}/A.java`;

const SOURCE = `package demo;

public class A {
  void a() {}
}

class B {
  void b() {}
}
`;

function snap(content: string, version = 1): FileSnapshot {
  return {
    workspaceId: W,
    fileUri: A_URI,
    languageId: 'java',
    version,
    content,
    trigger: 'open',
    observedAt: 0,
  };
}

function findingAt(line: number): DetectorFinding {
  return {
    line,
    result: {
      is_tc_candidate: true,
      category: 'modularity',
      benefit: 'b',
      conditions: 'c',
      signals: ['s'],
      not_tc_reason: null,
    },
  };
}

interface Call {
  readonly input: DetectorInput;
  resolve(result: DetectorResult): void;
}

/** Finds a type on every line starting `public class` or `class`; resolves when told. */
class ScriptedDetector implements Detector {
  readonly id = 'technicalcredit';
  version = 'claude:fp-1';
  skipsUnparsable = true;
  readonly calls: Call[] = [];
  private readonly listeners = new Set<(v: string) => void>();

  analyse(input: DetectorInput, signal: AbortSignal): Promise<DetectorResult> {
    return new Promise((resolve) => {
      this.calls.push({ input, resolve });
      signal.addEventListener(
        'abort',
        () => resolve(failureFromAbort(signal)),
        {
          once: true,
        },
      );
    });
  }

  answer(index: number): void {
    const { input } = this.calls[index];
    // As the real detector does: the TC annotation's form isn't valid Java (known issue 37). The
    // mock detector doesn't parse, so it finds types in an annotated file too.
    if (this.skipsUnparsable && input.content.includes('@TechnicalCredit({')) {
      this.calls[index].resolve({
        ok: false,
        failure: { kind: 'skipped', reason: 'syntax-errors' },
      });
      return;
    }
    const findings = input.content
      .split('\n')
      .flatMap((text, line) =>
        /^\s*(public )?class /.test(text) ? [findingAt(line)] : [],
      );
    this.calls[index].resolve({
      ok: true,
      output: { detectorId: this.id, detectorVersion: this.version, findings },
    });
  }

  setVersion(version: string): void {
    this.version = version;
    for (const listener of this.listeners) {
      listener(version);
    }
  }

  onVersionChange(listener: (v: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface SetupOptions {
  readonly timers?: FakeTimers;
  readonly quietMs?: number;
  readonly typeKeys?: TypeKeys;
}

function setup(
  cacheStore: CacheStore = createMemoryCacheStore(),
  options: SetupOptions = {},
) {
  const detector = new ScriptedDetector();
  const store = new SuggestionStore({ typeKeys: options.typeKeys });
  const scheduler = new Scheduler({
    inner: { submit: () => {}, closed: () => {} },
    detector,
    cache: new ResultCache({ store: cacheStore, now: () => 0 }),
    hash: sha256Hex,
    log: () => {},
    clock: options.timers ?? createFakeTimers(),
    quietMs: options.quietMs ?? 0,
    cooldownMs: 0,
    onDelivery: (d) => void store.deliver(d),
  });
  /** What the editor asks for a document holding `content`. */
  const read = (content: string): SuggestionQuery => ({
    fileUri: A_URI,
    contentHash: sha256Hex(content),
    detectorVersion: detector.version,
    lineCount: content.split('\n').length,
  });
  return { detector, store, scheduler, read, cacheStore };
}

describe('suggestions from the background agent (card 17)', () => {
  it('shows one suggestion per type once the open content is analysed, without changing it', async () => {
    const { scheduler, detector, store, read } = setup();
    scheduler.submit(snap(SOURCE));
    expect(store.suggestionsFor(read(SOURCE))).toEqual([]);

    detector.answer(0);
    await settle();

    expect(store.suggestionsFor(read(SOURCE)).map((s) => s.line)).toEqual([
      2, 6,
    ]);
    expect(detector.calls[0].input.content).toBe(SOURCE);
  });

  it('shows the same suggestions from the cache after a restart, with no analysis', async () => {
    const first = setup();
    first.scheduler.submit(snap(SOURCE));
    first.detector.answer(0);
    await settle();

    const restarted = setup(first.cacheStore);
    restarted.scheduler.submit(snap(SOURCE));
    await settle();

    expect(restarted.detector.calls).toHaveLength(0);
    expect(restarted.store.suggestionsFor(restarted.read(SOURCE))).toEqual(
      first.store.suggestionsFor(first.read(SOURCE)),
    );
  });

  it('never shows a result that settles after the document changed', async () => {
    const { scheduler, detector, store, read } = setup();
    scheduler.submit(snap(SOURCE, 1));
    const edited = SOURCE.replace('void a() {}', 'void a() { int x; }');
    scheduler.submit(snap(edited, 2));

    detector.answer(0);
    await settle();

    expect(store.suggestionsFor(read(edited))).toEqual([]);
  });

  it('hides every suggestion after a detector version switch, until results for it arrive', async () => {
    const { scheduler, detector, store, read } = setup();
    scheduler.submit(snap(SOURCE));
    detector.answer(0);
    await settle();
    expect(store.suggestionsFor(read(SOURCE))).toHaveLength(2);

    detector.setVersion('claude:fp-2');

    expect(store.suggestionsFor(read(SOURCE))).toEqual([]);
  });
});

/** The editor side of a click, without VS Code: the document and a recording preview. */
function target(content: string) {
  const lines = content.split('\n');
  return {
    fileUri: A_URI,
    text: content,
    lineCount: lines.length,
    lineText: (line: number) => lines[line] ?? '',
  };
}

function recordingSink() {
  const previews: { texts: string[]; line: number }[] = [];
  let next = 0;
  return {
    previews,
    previewAll: (texts: string[], line: number) => {
      previews.push({ texts, line });
      return Promise.resolve(texts.map(() => `p${++next}`));
    },
  };
}

describe('previewing a suggestion through the labeling flow (card 17)', () => {
  async function analysed() {
    const run = setup();
    run.scheduler.submit(snap(SOURCE));
    run.detector.answer(0);
    await settle();
    const presenter = new SuggestionPresenter({
      store: run.store,
      detectorVersion: () => run.detector.version,
      hash: sha256Hex,
    });
    return { ...run, presenter };
  }

  it('previews one formatted comment per finding at the type line, with its indentation', async () => {
    const indented = SOURCE.replace('class B {', '  class B {');
    const run = setup();
    run.scheduler.submit(snap(indented));
    run.detector.answer(0);
    await settle();
    const presenter = new SuggestionPresenter({
      store: run.store,
      detectorVersion: () => run.detector.version,
      hash: sha256Hex,
    });
    const sink = recordingSink();

    expect(await presenter.preview(target(indented), 6, sink)).toBe(
      'previewed',
    );
    expect(sink.previews).toEqual([
      {
        line: 6,
        texts: [formatTCComment(findingAt(6).result, '  ', 'single-file')],
      },
    ]);
  });

  it('marks a mock suggestion in its hint and in every previewed comment (US6)', async () => {
    const run = setup();
    run.detector.version = 'mock:mock-1';
    run.scheduler.submit(snap(SOURCE));
    run.detector.answer(0);
    await settle();
    const presenter = new SuggestionPresenter({
      store: run.store,
      detectorVersion: () => run.detector.version,
      hash: sha256Hex,
    });
    const [suggestion] = run.store.suggestionsFor(run.read(SOURCE));
    expect(hintTitle(suggestion.mock, suggestion.mode)).toContain(
      'not real TC advice',
    );

    const sink = recordingSink();
    await presenter.preview(target(SOURCE), 2, sink);
    expect(sink.previews[0].texts).toEqual([
      `${MOCK_SUGGESTION_COMMENT}
${formatTCComment(findingAt(2).result, '', 'single-file')}`,
    ]);
  });

  it('leaves a real suggestion unmarked', async () => {
    const { presenter, store, read } = await analysed();
    const [suggestion] = store.suggestionsFor(read(SOURCE));
    expect(hintTitle(suggestion.mock, suggestion.mode)).toBe(
      '$(lightbulb) TC suggestion available · single-file',
    );
    const sink = recordingSink();
    await presenter.preview(target(SOURCE), 2, sink);
    expect(sink.previews[0].texts[0]).not.toContain(MOCK_SUGGESTION_COMMENT);
  });

  it('opens nothing when the document changed since the hint was drawn', async () => {
    const { presenter } = await analysed();
    const sink = recordingSink();
    const edited = SOURCE.replace('void a() {}', 'void a() { int y; }');
    expect(await presenter.preview(target(edited), 2, sink)).toBe('stale');
    expect(sink.previews).toHaveLength(0);
  });

  it('opens nothing when the detector version changed since the hint was drawn', async () => {
    const { presenter, detector } = await analysed();
    const sink = recordingSink();
    detector.setVersion('claude:fp-2');
    expect(await presenter.preview(target(SOURCE), 2, sink)).toBe('stale');
    expect(sink.previews).toHaveLength(0);
  });
});

/** Delivery with real type keys parses first, which takes more than one turn. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await settle();
  }
}

/**
 * The labeling UI without VS Code: the document, the real pending-preview model, and the same
 * wiring the composition root does (holds, hidden hints, handled findings). Edits arrive as the
 * editor reports them: the preview's insert before its ids exist; Dismiss's delete just after the
 * preview is resolved. As in `PendingAnnotation`, every edit re-finds the previews by their text.
 */
async function labeling(options: { readonly mock?: boolean } = {}) {
  const timers = createFakeTimers();
  const QUIET = 1_000;
  const run = setup(createMemoryCacheStore(), {
    timers,
    quietMs: QUIET,
    typeKeys: typeKeysFor,
  });
  run.detector.skipsUnparsable = options.mock !== true;
  let content = SOURCE;
  let version = 1;
  const report = () =>
    run.scheduler.submit({
      ...snap(content, version),
      trigger: 'edit',
      observedAt: timers.now(),
    });
  let track = (_change: TextChange) => {};
  const edit = (next: string) => {
    const change = lineChange(content, next);
    content = next;
    version += 1;
    report();
    track(change);
  };

  report();
  timers.advance(QUIET);
  run.detector.answer(0);
  // The parser's first use loads its grammar: wait for the delivery itself.
  for (let i = 0; i < 200; i++) {
    if (run.store.suggestionsFor(run.read(SOURCE)).length > 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  const presenter = new SuggestionPresenter({
    store: run.store,
    detectorVersion: () => run.detector.version,
    hash: sha256Hex,
  });
  let n = 0;
  const previews = new PendingPreviews(() => `p${++n}`);
  previews.onPending(({ uri, count }) => {
    if (count > 0) {
      run.scheduler.holdForLabeling(W, uri);
    } else {
      run.scheduler.releaseFromLabeling(W, uri);
    }
    run.store.setPendingPreviews(uri, count);
  });
  previews.onResolved(({ id, outcome }) => presenter.resolved(id, outcome));
  track = (change) => {
    previews.applyChanges(A_URI, [change]);
  };
  const deleteItems = (items: readonly PendingItem[]) => {
    const intact = items.filter((item) =>
      previewIntact(content.split('\n'), item),
    );
    for (const item of [...intact].sort((a, b) => b.start - a.start)) {
      const lines = content.split('\n');
      lines.splice(item.start, item.end - item.start + 1);
      edit(lines.join('\n'));
    }
    return intact;
  };
  /** Set to make the next preview wait between deleting old previews and inserting new ones. */
  let pause: (() => Promise<void>) | undefined;

  // As `PendingAnnotation.previewAll` does.
  const sink = {
    previewAll: async (texts: string[], insertLine: number) => {
      previews.beginReplace(A_URI);
      try {
        previews.verify(A_URI, content.split('\n'));
        const replaced = previews.dismissFile(A_URI, 'replaced');
        const line = lineAfterRemoving(deleteItems(replaced), insertLine);
        if (pause !== undefined) {
          await pause();
        }
        const lines = content.split('\n');
        const inserted = texts.flatMap((t) => t.split('\n'));
        edit(
          [...lines.slice(0, line), ...inserted, ...lines.slice(line)].join(
            '\n',
          ),
        );
        let start = line;
        const ranges = texts.map((t) => {
          const lines = t.split('\n');
          const range = { start, end: start + lines.length - 1, lines };
          start += lines.length;
          return range;
        });
        const ids = previews.add(A_URI, ranges);
        previews.verify(A_URI, content.split('\n'));
        return ids;
      } finally {
        previews.endReplace(A_URI);
      }
    },
  };
  const dismiss = (id: string) => {
    previews.verify(A_URI, content.split('\n'));
    const dismissed = previews.dismiss(id);
    if (dismissed !== undefined) {
      deleteItems([dismissed.item]);
    }
  };
  const visible = () => run.store.suggestionsFor(run.read(content));
  return {
    ...run,
    timers,
    QUIET,
    presenter,
    previews,
    sink,
    dismiss,
    edit,
    visible,
    content: () => content,
    setPause: (next: (() => Promise<void>) | undefined) => {
      pause = next;
    },
  };
}

/**
 * The one change an editor reports for replacing `before` with `after`: the lines between their
 * common first and last lines, as whole lines.
 */
function lineChange(before: string, after: string): TextChange {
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
  const added = b.slice(first, b.length - last);
  return {
    startLine: first,
    startCharacter: 0,
    endLine: a.length - last,
    endCharacter: 0,
    text: added.map((text) => `${text}\n`).join(''),
  };
}

describe('labeling a suggestion without a feedback loop (card 17)', () => {
  beforeAll(() => {
    initParser();
  });

  it('analyses nothing while a preview is pending, and the final content once after Dismiss', async () => {
    const run = await labeling();
    expect(await run.presenter.preview(target(SOURCE), 6, run.sink)).toBe(
      'previewed',
    );
    expect(run.visible()).toEqual([]);

    run.timers.advance(60_000);
    expect(run.detector.calls).toHaveLength(1);

    const [id] = run.previews.itemsFor(A_URI).map((item) => item.id);
    run.dismiss(id);
    expect(run.content()).toBe(SOURCE);
    run.timers.advance(run.QUIET);

    // Back to content already analysed: the cache answers, with no second analysis.
    expect(run.detector.calls).toHaveLength(1);
    await flush();
    expect(run.visible().map((s) => s.line)).toEqual([2]);
  });

  it('runs one analysis after Accept, and offers nothing for content that does not parse', async () => {
    const run = await labeling();
    await run.presenter.preview(target(SOURCE), 2, run.sink);
    const [id] = run.previews.itemsFor(A_URI).map((item) => item.id);
    run.previews.accept(id);
    run.timers.advance(run.QUIET);

    expect(run.detector.calls.map((c) => c.input.content)).toEqual([
      SOURCE,
      run.content(),
    ]);
    run.timers.advance(60_000);
    expect(run.detector.calls).toHaveLength(2);

    // Known issue 37: the accepted annotation leaves the file unparsable, so it is skipped and
    // no suggestion is shown for it until it parses again.
    run.detector.answer(1);
    await flush();
    expect(run.visible()).toEqual([]);
  });

  it("offers a dismissed finding again once its type's code changes, and not before", async () => {
    const run = await labeling();
    await run.presenter.preview(target(SOURCE), 6, run.sink);
    run.dismiss(run.previews.itemsFor(A_URI)[0].id);
    run.timers.advance(run.QUIET);
    await flush();
    expect(run.visible().map((s) => s.line)).toEqual([2]);

    // An edit in another type: B's key is unchanged, so it stays handled.
    run.edit(SOURCE.replace('void a() {}', 'void a() { int x; }'));
    run.timers.advance(run.QUIET);
    run.detector.answer(1);
    await flush();
    expect(run.visible().map((s) => s.line)).toEqual([2]);

    // An edit inside B: offered again.
    run.edit(run.content().replace('void b() {}', 'void b() { int y; }'));
    run.timers.advance(run.QUIET);
    run.detector.answer(2);
    await flush();
    expect(run.visible().map((s) => s.line)).toEqual([2, 6]);
  });
});

describe('labeling regressions from the PR #22 review (card 17)', () => {
  beforeAll(() => {
    initParser();
  });

  it('never offers an accepted finding again after reanalysis, even from a detector that reads the annotated file', async () => {
    const run = await labeling({ mock: true });
    await run.presenter.preview(target(SOURCE), 2, run.sink);
    const [id] = run.previews.itemsFor(A_URI).map((item) => item.id);
    run.previews.accept(id);
    run.timers.advance(run.QUIET);
    run.detector.answer(1);
    await flush();

    // A moved down below its annotation and is still found, but under the same type identity,
    // so only B is offered.
    const lines = run.content().split('\n');
    const bLine = lines.indexOf('class B {');
    expect(run.visible().map((s) => s.line)).toEqual([bLine]);
    expect(run.detector.calls).toHaveLength(2);
  });

  it('releases the hold and offers the suggestion again when the preview is undone', async () => {
    const run = await labeling();
    await run.presenter.preview(target(SOURCE), 6, run.sink);
    const [id] = run.previews.itemsFor(A_URI).map((item) => item.id);
    expect(run.scheduler.fileState(W, A_URI)?.waitingFor).toBe('labeling');

    // Undo restores the content from before the preview; the preview is invalidated, not handled.
    run.edit(SOURCE);
    expect(run.previews.itemsFor(A_URI)).toEqual([]);
    expect(run.scheduler.fileState(W, A_URI)?.waitingFor).not.toBe('labeling');
    run.timers.advance(run.QUIET);
    await flush();
    expect(run.detector.calls).toHaveLength(1);
    expect(run.visible().map((s) => s.line)).toEqual([2, 6]);

    // A stale Dismiss of the undone preview deletes nothing.
    run.dismiss(id);
    expect(run.content()).toBe(SOURCE);
  });

  it('after close without saving and reopen, a stale Dismiss leaves the real code alone', async () => {
    const run = await labeling();
    await run.presenter.preview(target(SOURCE), 6, run.sink);
    const [id] = run.previews.itemsFor(A_URI).map((item) => item.id);

    // Closing drops the file's previews, as `PendingAnnotation` does, and releases the hold.
    run.previews.dismissFile(A_URI, 'invalidated');
    run.scheduler.closed({
      workspaceId: W,
      fileUri: A_URI,
      observedAt: run.timers.now(),
    });
    run.store.fileClosed(A_URI);
    expect(run.scheduler.fileState(W, A_URI)?.waitingFor).not.toBe('labeling');

    // Reopened from disk, without the preview.
    run.edit(SOURCE);
    run.dismiss(id);
    expect(run.content()).toBe(SOURCE);
    run.timers.advance(run.QUIET);
    await flush();
    expect(run.visible().map((s) => s.line)).toEqual([2, 6]);
  });

  it('keeps an identical accepted block when a new preview is undone and then dismissed', async () => {
    // Every finding here formats to the same text, so A's accepted block and B's preview match.
    const run = await labeling({ mock: true });
    await run.presenter.preview(target(SOURCE), 2, run.sink);
    run.previews.accept(run.previews.itemsFor(A_URI)[0].id);
    run.timers.advance(run.QUIET);
    run.detector.answer(1);
    await flush();
    const accepted = run.content();
    const [b] = run.visible();

    await run.presenter.preview(target(accepted), b.line, run.sink);
    const [id] = run.previews.itemsFor(A_URI).map((item) => item.id);
    run.edit(accepted); // Undo the insertion.
    run.dismiss(id);

    expect(run.content()).toBe(accepted);
    expect(run.previews.itemsFor(A_URI)).toEqual([]);
  });

  it('stays held while a re-preview is half done, even past the quiet period', async () => {
    const run = await labeling();
    await run.presenter.preview(target(SOURCE), 6, run.sink);
    const [old] = run.previews.itemsFor(A_URI);
    // The engineer edits A while B's preview is pending: new content, held.
    run.edit(run.content().replace('void a() {}', 'void a() { int x; }'));
    const texts = [
      run
        .content()
        .split('\n')
        .slice(old.start, old.end + 1)
        .join('\n'),
    ];

    let during: string | undefined;
    run.setPause(() => {
      // The old preview is deleted and the new one not yet inserted: transient content.
      run.timers.advance(run.QUIET * 5);
      during = run.scheduler.fileState(W, A_URI)?.waitingFor;
      return Promise.resolve();
    });
    await run.sink.previewAll(texts, old.start);

    expect(during).toBe('labeling');
    expect(run.detector.calls).toHaveLength(1);
    expect(run.previews.itemsFor(A_URI)).toHaveLength(1);
    run.timers.advance(run.QUIET * 5);
    expect(run.detector.calls).toHaveLength(1);
    expect(run.scheduler.fileState(W, A_URI)?.waitingFor).toBe('labeling');
  });

  it('releases the hold when a re-preview fails part-way', async () => {
    const run = await labeling();
    await run.presenter.preview(target(SOURCE), 6, run.sink);
    run.setPause(() => Promise.reject(new Error('edit failed')));
    await expect(run.sink.previewAll(['// x'], 6)).rejects.toThrow(
      'edit failed',
    );
    // The old preview was removed and no new one registered: nothing is pending.
    expect(run.previews.itemsFor(A_URI)).toEqual([]);
    expect(run.scheduler.fileState(W, A_URI)?.waitingFor).not.toBe('labeling');
  });
});
