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
import { SuggestionPresenter } from '@/background/suggestions/suggestionPresenter';
import {
  SuggestionStore,
  type SuggestionQuery,
} from '@/background/suggestions/suggestionStore';
import type { CacheStore } from '@/background/cache/resultCache';
import { formatTCComment } from '@/comment/formatComment';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';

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

function setup(cacheStore: CacheStore = createMemoryCacheStore()) {
  const detector = new ScriptedDetector();
  const store = new SuggestionStore();
  const scheduler = new Scheduler({
    inner: { submit: () => {}, closed: () => {} },
    detector,
    cache: new ResultCache({ store: cacheStore, now: () => 0 }),
    hash: sha256Hex,
    log: () => {},
    clock: createFakeTimers(),
    quietMs: 0,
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
      { line: 6, texts: [formatTCComment(findingAt(6).result, '  ')] },
    ]);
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
