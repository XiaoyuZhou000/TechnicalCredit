import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_QUIET_MS,
} from '@/background/scheduler/scheduler';
import { fileTimeoutMs } from '@/background/detector/realDetector';
import { LiveCallError } from '@/background/live/liveErrors';
import { MemoryQuotaStore } from '@/background/live/quotaStore';
import {
  E2EDoc,
  FAKED_INTERNAL_MODULES,
  fixture,
  flush,
  startE2E,
  W,
  type E2E,
} from '@/test/background/endToEndHarness';
import { initParser } from '@/test/context/parserSetup';
import { HEURISTIC_CATEGORIES } from '@/prompts/heuristics';
import {
  answer,
  candidate,
  hold,
  notCandidate,
  type Script,
} from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 18 (BA-18): the interactive workflow end to end, on the production assembly with only
 * external boundaries faked (see `endToEndHarness.ts`). Test names carry the IDs the
 * traceability table in ARCHITECTURE.md ("Verification (card 18)") cites.
 */

const QUIET = DEFAULT_QUIET_MS;
const COOL = DEFAULT_COOLDOWN_MS;

/** Every type the real detector analyses gets one abstraction finding. */
const ABSTRACTION = { abstraction: answer(candidate('abstraction')) };

/** 0-based lines declaring a top-level type, found the way a reader would. */
function typeLines(text: string): number[] {
  return text
    .split('\n')
    .flatMap((line, n) =>
      /^(public )?(abstract )?(class|interface|enum) /.test(line) ? [n] : [],
    );
}

/** Runs past the quiet period and lets the analysis and its delivery settle. */
async function analyse(e2e: E2E): Promise<void> {
  await e2e.tick(QUIET);
  await flush(50);
}

beforeAll(() => {
  initParser();
});

describe('end to end: the harness (card 18)', () => {
  it('E2E-00 harness: assembles with fake boundaries and no real client', () => {
    const e2e = startE2E();
    expect(e2e.assembly.scheduler.files()).toEqual([]);
    expect(e2e.assembly.detector.mode).toBe('real');
    expect(FAKED_INTERNAL_MODULES.length).toBeGreaterThan(0);
    expect(e2e.claude.calls).toEqual([]);
    e2e.shutdown();
  });
});

describe('end to end: from file event to a current suggestion (card 18 US1)', () => {
  it('E2E-01 open, edit and save a multi-type file: one current suggestion per top-level type on its original line', async () => {
    const e2e = startE2E({ script: ABSTRACTION });
    const doc = e2e.open('MultiType.java');
    await e2e.tick(1000);
    e2e.edit(doc, doc.getText().replace('CLOSED', 'CLOSED,\n  ARCHIVED'));
    e2e.save(doc);
    expect(e2e.analyses()).toBe(0);

    await analyse(e2e);

    expect(e2e.analyses()).toBe(1);
    expect(e2e.visible(doc).map((s) => s.line)).toEqual(
      typeLines(doc.getText()),
    );
    expect(typeLines(doc.getText())).toHaveLength(3);
    for (const suggestion of e2e.visible(doc)) {
      expect(suggestion.mock).toBe(false);
      expect(suggestion.findings.map((f) => f.result.category)).toEqual([
        'abstraction',
      ]);
    }
    // The file is never changed by the analysis itself.
    expect(doc.getText()).toContain('ARCHIVED');
    expect(e2e.errors).toEqual([]);
    e2e.shutdown();
  });

  it('E2E-02 preview, accept and dismiss: the file changes only as chosen, nothing runs while a preview is pending, and a handled finding returns only when its type changes', async () => {
    const e2e = startE2E({ script: ABSTRACTION });
    const doc = e2e.open('MultiType.java');
    const original = doc.getText();
    await analyse(e2e);
    const [service, repository, status] = typeLines(original);
    expect(e2e.visible(doc).map((s) => s.line)).toEqual([
      service,
      repository,
      status,
    ]);

    // Preview: real text is inserted, the file is held, and every hint hides.
    expect(await e2e.click(doc, service)).toBe('previewed');
    const [id] = e2e.pendingIds(doc);
    expect(doc.getText()).toContain('@TechnicalCredit({');
    expect(e2e.visible(doc)).toEqual([]);
    await e2e.tick(COOL * 6);
    // Not even a skipped run: started counts skips too.
    expect(e2e.started()).toBe(1);
    expect(e2e.assembly.scheduler.fileState(W, doc.fileUri)?.waitingFor).toBe(
      'labeling',
    );

    // Dismiss: the text is exactly as before, and the cache answers it with no new analysis.
    e2e.dismiss(doc, id);
    expect(doc.getText()).toBe(original);
    await analyse(e2e);
    expect(e2e.analyses()).toBe(1);
    // The dismissed finding stays hidden; the other two are offered.
    expect(e2e.visible(doc).map((s) => s.line)).toEqual([repository, status]);

    // An edit to another type keeps it hidden.
    e2e.edit(doc, doc.getText().replace('CLOSED', 'CLOSED,\n  ARCHIVED'));
    await e2e.tick(COOL);
    await analyse(e2e);
    expect(e2e.analyses()).toBe(2);
    expect(e2e.visible(doc).map((s) => s.line)).not.toContain(service);

    // An edit inside it offers it again.
    e2e.edit(
      doc,
      doc
        .getText()
        .replace('this.cache = cache;', 'this.cache = cache;\n    log();'),
    );
    await e2e.tick(COOL);
    await analyse(e2e);
    expect(e2e.analyses()).toBe(3);
    expect(e2e.visible(doc).map((s) => s.line)).toContain(service);

    // Accept keeps the annotation; the edit it made runs one analysis, which the real detector
    // skips because the annotation's form isn't valid Java (known issue 37).
    const before = e2e.started();
    const statusLine = typeLines(doc.getText())[2];
    expect(await e2e.click(doc, statusLine)).toBe('previewed');
    e2e.accept(doc, e2e.pendingIds(doc)[0]);
    expect(doc.getText()).toContain('@TechnicalCredit({');
    await e2e.tick(COOL);
    await analyse(e2e);
    expect(e2e.started()).toBe(before + 1);
    expect(e2e.latest(doc)?.skipped).toBe('syntax-errors');
    expect(e2e.visible(doc)).toEqual([]);
    e2e.shutdown();
  });
});

describe('end to end: construct enumeration through the real detector (card 18 US1)', () => {
  it('E2E-03 package and imports reach every type, and each top-level type is analysed once', async () => {
    const e2e = startE2E();
    e2e.open('MultiType.java');
    await analyse(e2e);

    const heuristic = e2e.claude.calls.filter((c) => c.kind === 'heuristic');
    // Eight heuristics for each of the three top-level types; no ADRs are configured.
    expect(heuristic).toHaveLength(3 * 8);
    for (const call of heuristic) {
      expect(call.user).toContain('package com.example.orders;');
      expect(call.user).toContain('import java.util.List;');
      expect(call.user).toContain('import java.util.Map;');
    }
    const sources = new Set(
      heuristic.map((c) => c.user.split('Class source:')[1] ?? ''),
    );
    expect(sources.size).toBe(3);
    e2e.shutdown();
  });

  it('E2E-04 a nested class is analysed only within its outer type and never gets its own hint', async () => {
    const e2e = startE2E({ script: ABSTRACTION });
    const doc = e2e.open('Nested.java');
    await analyse(e2e);

    const heuristic = e2e.claude.calls.filter((c) => c.kind === 'heuristic');
    expect(heuristic).toHaveLength(8);
    expect(heuristic[0].user).toContain('static class Entry');
    expect(e2e.visible(doc).map((s) => s.line)).toEqual(
      typeLines(doc.getText()),
    );
    e2e.shutdown();
  });

  it('E2E-05 empty and comments-only files make no Claude call and show nothing', async () => {
    const e2e = startE2E({ script: ABSTRACTION });
    const empty = e2e.open('Empty.java');
    const comments = e2e.open('CommentsOnly.java');
    await analyse(e2e);

    expect(e2e.claude.calls).toEqual([]);
    expect(e2e.visible(empty)).toEqual([]);
    expect(e2e.visible(comments)).toEqual([]);
    // A file with no types is an analysis with no findings (constitution III caches those).
    expect(e2e.latest(empty)).toMatchObject({ ok: true, findings: 0 });
    e2e.shutdown();
  });

  it('E2E-06 a file with a syntax error is skipped with no call and nothing cached', async () => {
    const e2e = startE2E({ script: ABSTRACTION });
    const doc = e2e.open('Broken.java');
    await analyse(e2e);

    expect(e2e.claude.calls).toEqual([]);
    expect(e2e.latest(doc)?.skipped).toBe('syntax-errors');
    expect(e2e.cached(doc)).toBe(false);
    expect(e2e.visible(doc)).toEqual([]);
    e2e.shutdown();
  });

  it('E2E-07 a file over the type cap is skipped with no call, costs no attempt, and is shown as too large', async () => {
    const e2e = startE2E({ script: ABSTRACTION });
    const doc = e2e.open('FourTypes.java');
    await analyse(e2e);

    expect(e2e.claude.calls).toEqual([]);
    expect(e2e.latest(doc)?.skipped).toBe('too-many-types');
    expect(e2e.cached(doc)).toBe(false);
    expect(e2e.assembly.live.status().attempts?.used).toBe(0);
    e2e.shutdown();
  });
});

/** Every heuristic call is held until released, so an analysis runs as long as a test wants. */
const HOLD_ALL: Script = Object.fromEntries(
  HEURISTIC_CATEGORIES.map((category) => [category, hold(notCandidate())]),
);

/** Releases held calls until the running analysis has nothing left waiting. */
async function drain(e2e: E2E): Promise<void> {
  for (let i = 0; i < 50 && e2e.claude.held() > 0; i++) {
    e2e.claude.releaseAll();
    await flush(10);
  }
  await flush(20);
}

/** The content each analysis started with, read from its first prompt's class source. */
function analysedSources(e2e: E2E): string[] {
  const seen: string[] = [];
  for (const call of e2e.claude.calls) {
    const source = call.user.split('Class source:')[1] ?? '';
    if (call.category === 'abstraction') {
      seen.push(source);
    }
  }
  return seen;
}

const classWith = (field: string): string => `class A {\n  int ${field};\n}\n`;

describe('end to end: scheduling, timing and cache rules (card 18 US2)', () => {
  it('E2E-10 the Sprint 1 sequence 0 -> 1 -> 2 -> 2 with the real detector', async () => {
    const e2e = startE2E({ script: HOLD_ALL });
    const doc = e2e.open('A.java', classWith('v0'));
    const counts: number[] = [];

    for (let i = 1; i <= 5; i++) {
      await e2e.tick(1000);
      e2e.edit(doc, classWith(`v${i}`)); // an edit every second
    }
    counts.push(e2e.started());

    await e2e.tick(QUIET); // 3 s of quiet: the first analysis starts and is held
    counts.push(e2e.started());
    await e2e.tick(2000);
    await drain(e2e); // it settles 2 s later

    for (let i = 6; i <= 15; i++) {
      await e2e.tick(1000);
      e2e.edit(doc, classWith(`v${i}`)); // edits while cooling down
    }
    await e2e.tick(COOL); // past both deadlines: exactly one follow-up
    counts.push(e2e.started());
    await drain(e2e);

    await e2e.tick(COOL * 2); // nothing new
    counts.push(e2e.started());

    expect(counts).toEqual([0, 1, 2, 2]);
    // Each analysis ran the newest content of its time.
    expect(analysedSources(e2e).map((s) => /int (v\d+)/.exec(s)?.[1])).toEqual([
      'v5',
      'v15',
    ]);
    e2e.shutdown();
  });

  it('E2E-11 Auto Save, open and activate repeats cause no lookup, call or deadline change', async () => {
    const e2e = startE2E();
    const doc = e2e.open('MultiType.java');
    await analyse(e2e);
    const lookups = e2e.assembly.cache.stats();
    const before = e2e.assembly.scheduler.fileState(W, doc.fileUri);

    for (let i = 0; i < 10; i++) {
      e2e.save(doc); // Auto Save with nothing changed
      e2e.events.activated(doc);
      e2e.events.opened(doc);
      await e2e.tick(1000);
    }
    await e2e.tick(COOL * 2);

    expect(e2e.started()).toBe(1);
    expect(e2e.assembly.cache.stats()).toEqual(lookups);
    expect(e2e.assembly.scheduler.fileState(W, doc.fileUri)?.lastChangeAt).toBe(
      before?.lastChangeAt,
    );
    expect(e2e.assembly.scheduler.stats().duplicates).toBeGreaterThanOrEqual(
      30,
    );
    e2e.shutdown();
  });

  it('E2E-12 the cache is rechecked right before launch: a result another window stored starts no call', async () => {
    const shared = startE2E();
    const other = startE2E({
      cacheStore: shared.cacheStore,
      quotaStore: shared.quotaStore,
      clock: shared.clock,
    });
    const text = fixture('MultiType.java');
    // The other window opens the file first; this one opens it 2 s later, so its work becomes due
    // at 2 s + quiet, after the other window has analysed and stored the same content.
    other.open('MultiType.java', text);
    await shared.tick(2000);
    const doc = shared.open('MultiType.java', text);
    await shared.tick(QUIET - 2000);
    await flush(50);
    expect(other.analyses()).toBe(1);
    expect(shared.started()).toBe(0); // still in its quiet period

    await shared.tick(2000);
    await flush(50);
    expect(shared.started()).toBe(0);
    expect(shared.latest(doc)?.source).toBe('cache');
    other.shutdown();
    shared.shutdown();
  });

  it('E2E-13 files are scheduled independently within the concurrency limit and the usage limit', async () => {
    // Concurrency: two analyses at once (DEFAULT_MAX_CONCURRENT); a third file waits for a slot.
    const e2e = startE2E({ script: HOLD_ALL });
    const docs = ['A.java', 'B.java', 'C.java'].map((name, i) =>
      e2e.open(name, classWith(`f${i}`)),
    );
    await e2e.tick(QUIET);
    expect(e2e.started()).toBe(2);
    expect(
      e2e.assembly.scheduler.fileState(W, docs[2].fileUri)?.waitingFor,
    ).toBe('slot');
    await drain(e2e);
    await drain(e2e);
    await drain(e2e);
    expect(e2e.started()).toBe(3);
    expect(docs.every((doc) => e2e.latest(doc)?.ok === true)).toBe(true);
    e2e.shutdown();

    // Usage: one attempt left of 400. One file is admitted; the other waits for the live gate,
    // keeps its content, and runs once the 24 h window has rolled on.
    const quota = new MemoryQuotaStore();
    await quota.transact(() => ({
      attempts: Array.from({ length: 399 }, () => 0),
      requests: [],
      reservations: [],
    }));
    const limited = startE2E({ quotaStore: quota });
    const first = limited.open('A.java', classWith('a'));
    await limited.tick(1000);
    const second = limited.open('B.java', classWith('b'));
    await limited.tick(QUIET);
    await flush(50);
    expect(limited.latest(first)?.ok).toBe(true);
    expect(limited.latest(second)).toBeUndefined();
    expect(
      limited.assembly.scheduler.fileState(W, second.fileUri)?.waitingFor,
    ).toBe('live');

    limited.clock.advance(24 * 60 * 60 * 1000);
    await limited.tick(60_000);
    await flush(50);
    expect(limited.latest(second)?.ok).toBe(true);
    expect(limited.analyses()).toBe(2);
    limited.shutdown();
  });

  it('E2E-14 coalescing, in-flight deduplication, latest-pending, cooldown and cancellation in one run', async () => {
    const e2e = startE2E({ script: HOLD_ALL });
    const doc = e2e.open('A.java', classWith('v1'));
    await e2e.tick(1000);
    e2e.edit(doc, classWith('v2'));
    await e2e.tick(1000);
    e2e.edit(doc, classWith('v3')); // coalesced: only v3 is analysed
    await e2e.tick(QUIET);
    expect(e2e.started()).toBe(1);

    // While v3 runs: no second call for the file, and only the latest content stays pending.
    e2e.edit(doc, classWith('v4'));
    e2e.edit(doc, classWith('v5'));
    e2e.edit(doc, classWith('v3')); // back to the running content: pending cleared
    e2e.edit(doc, classWith('v6'));
    await e2e.tick(5000);
    expect(e2e.started()).toBe(1);
    expect(
      e2e.assembly.scheduler.fileState(W, doc.fileUri)?.pending?.contentHash,
    ).toBeDefined();

    await drain(e2e);
    await e2e.tick(COOL - 100);
    expect(e2e.started()).toBe(1); // the cooldown holds the follow-up
    await e2e.tick(200);
    expect(e2e.started()).toBe(2);
    expect(analysedSources(e2e).map((s) => /int (v\d+)/.exec(s)?.[1])).toEqual([
      'v3',
      'v6',
    ]);

    // Disposal cancels the running analysis: its calls are aborted and nothing is cached.
    const running = e2e.claude.calls.filter((c) => c.user.includes('int v6;'));
    e2e.shutdown();
    await flush(20);
    expect(running.length).toBeGreaterThan(0);
    expect(running.every((c) => c.signal.aborted)).toBe(true);
    expect(e2e.cached(doc)).toBe(false);
  });

  it('E2E-15 close and dispose leave no timers behind and no late state change', async () => {
    const e2e = startE2E({ script: HOLD_ALL });
    const closed = e2e.open('A.java', classWith('a'));
    e2e.edit(closed, classWith('b'));
    expect(e2e.clock.pendingCount).toBeGreaterThan(0);
    e2e.close(closed);
    await flush(20);
    expect(e2e.clock.pendingCount).toBe(0);
    expect(e2e.started()).toBe(0);

    const running = e2e.open('B.java', classWith('c'));
    await e2e.tick(QUIET);
    expect(e2e.started()).toBe(1);
    e2e.shutdown();
    e2e.claude.releaseAll();
    await flush(20);
    expect(e2e.clock.pendingCount).toBe(0);
    expect(e2e.visible(running)).toEqual([]);
    expect(e2e.errors).toEqual([]);
  });

  it('E2E-16 after a restart or a reopen, a cached result is reused with no call and its suggestion appears', async () => {
    const first = startE2E({ script: ABSTRACTION });
    const doc = first.open('MultiType.java');
    await analyse(first);
    const lines = first.visible(doc).map((s) => s.line);
    expect(lines).toHaveLength(3);

    // Reopen in the same session.
    first.close(doc);
    const reopened = first.open('MultiType.java');
    await analyse(first);
    expect(first.started()).toBe(1);
    expect(first.visible(reopened).map((s) => s.line)).toEqual(lines);

    // A window reload: a new session over the same storage.
    const second = first.restart();
    const restored = second.open('MultiType.java');
    await analyse(second);
    expect(second.started()).toBe(0);
    expect(second.claude.calls).toEqual([]);
    expect(second.visible(restored).map((s) => s.line)).toEqual(lines);
    second.shutdown();
  });

  it('E2E-17 the BA-16 stale-result scenario: current content keeps its entry, storage stays bounded, and going back costs no call', async () => {
    const e2e = startE2E({ script: HOLD_ALL });
    const doc = e2e.open('A.java', classWith('c'));
    await e2e.tick(QUIET);
    await drain(e2e); // C analysed and cached
    expect(e2e.cached(doc)).toBe(true);

    e2e.edit(doc, classWith('a'));
    await e2e.tick(COOL);
    expect(e2e.started()).toBe(2); // A runs, held
    e2e.edit(doc, classWith('c')); // back to C while A runs
    await e2e.tick(QUIET);
    await drain(e2e); // A settles after the file moved on: a stale result
    await e2e.tick(COOL);
    await flush(20);
    expect(e2e.started()).toBe(2); // C came from the cache
    expect(e2e.cached(doc)).toBe(true);
    expect(e2e.visible(doc)).toEqual([]); // no findings, and nothing stale shown

    // Five distinct contents: the scope keeps four, never evicting the current one.
    for (const field of ['d', 'e', 'f', 'g']) {
      e2e.edit(doc, classWith(field));
      await e2e.tick(COOL + QUIET);
      await drain(e2e);
    }
    const hits = ['c', 'a', 'd', 'e', 'f', 'g'].filter((field) => {
      const probe = new E2EDoc('A.java', classWith(field));
      return e2e.cached(probe);
    });
    expect(hits).toHaveLength(4);
    expect(hits).toContain('g');
    e2e.shutdown();
  });
});

describe('end to end: the real detector path fails safely (card 18 US3)', () => {
  it('E2E-20 a successful analysis is cached and delivered as current suggestions', async () => {
    const e2e = startE2E({ script: ABSTRACTION });
    const doc = e2e.open('MultiType.java');
    await analyse(e2e);
    expect(e2e.latest(doc)).toMatchObject({ source: 'detector', ok: true });
    expect(e2e.cached(doc)).toBe(true);
    expect(e2e.visible(doc)).toHaveLength(3);
    e2e.shutdown();
  });

  it('E2E-21 an analysis with no findings is cached and shows nothing', async () => {
    const e2e = startE2E();
    const doc = e2e.open('MultiType.java');
    await analyse(e2e);
    expect(e2e.latest(doc)).toMatchObject({ ok: true, findings: 0 });
    expect(e2e.cached(doc)).toBe(true);
    expect(e2e.visible(doc)).toEqual([]);
    e2e.shutdown();
  });

  const failures: readonly (readonly [string, Script])[] = [
    ['a malformed response', { abstraction: answer('not a TC answer') }],
    [
      'one type failing',
      { modularity: { kind: 'reject', error: new Error('provider error') } },
    ],
  ];

  it.each(failures)(
    'E2E-22 %s: nothing cached, nothing shown, and no retry without a new change',
    async (_name, script) => {
      const e2e = startE2E({ script });
      const doc = e2e.open('MultiType.java');
      await analyse(e2e);
      expect(e2e.latest(doc)?.ok).toBe(false);
      expect(e2e.cached(doc)).toBe(false);
      expect(e2e.visible(doc)).toEqual([]);
      await e2e.tick(COOL * 6);
      expect(e2e.started()).toBe(1);
      e2e.shutdown();
    },
  );

  it('E2E-22 a timeout: nothing cached or shown, and no retry without a new change', async () => {
    const e2e = startE2E({ script: HOLD_ALL });
    const doc = e2e.open('A.java', classWith('a'));
    await e2e.tick(QUIET);
    expect(e2e.started()).toBe(1);
    await e2e.tick(fileTimeoutMs(1) + 1000); // one type's time limit passes
    await flush(20);
    expect(e2e.latest(doc)?.ok).toBe(false);
    expect(e2e.claude.calls.every((c) => c.signal.aborted)).toBe(true);
    expect(e2e.cached(doc)).toBe(false);
    await e2e.tick(COOL * 6);
    expect(e2e.started()).toBe(1);
    e2e.shutdown();
  });

  it('E2E-22 a cancellation (live analysis disabled mid-run): nothing cached or shown, and no retry while disabled', async () => {
    const e2e = startE2E({ script: HOLD_ALL });
    const doc = e2e.open('A.java', classWith('a'));
    await e2e.tick(QUIET);
    // What Technical Credit: Disable Live Background Analysis does.
    e2e.setLiveEnabled(false);
    e2e.assembly.live.disable();
    e2e.assembly.detector.cancelLive();
    await flush(20);
    expect(e2e.claude.calls.every((c) => c.signal.aborted)).toBe(true);
    expect(e2e.cached(doc)).toBe(false);
    expect(e2e.visible(doc)).toEqual([]);
    await e2e.tick(COOL * 6);
    expect(e2e.started()).toBe(1);
    e2e.shutdown();
  });

  it('E2E-22 a rate limit: nothing cached or shown, the gate pauses, and the content is retried once only after the pause', async () => {
    const e2e = startE2E({
      script: {
        abstraction: {
          kind: 'reject',
          error: new LiveCallError('rate-limit', 'HTTP 429', 20_000),
        },
      },
    });
    const doc = e2e.open('A.java', classWith('a'));
    await analyse(e2e);
    expect(e2e.started()).toBe(1);
    expect(e2e.cached(doc)).toBe(false);
    expect(e2e.visible(doc)).toEqual([]);
    expect(e2e.assembly.live.gate().reason).toBe('paused');

    await e2e.tick(15_000); // still paused: no retry
    expect(e2e.started()).toBe(1);
    await e2e.tick(10_000); // the pause ended: one retry, rate-limited again
    await flush(20);
    expect(e2e.started()).toBe(2);
    await e2e.tick(120_000); // interrupted twice: it waits for an edit or Retry
    expect(e2e.started()).toBe(2);
    e2e.shutdown();
  });

  it('E2E-23 a missing or rejected credential: no paid call, the state is reported, and nothing loops', async () => {
    const missing = startE2E({ credential: false });
    const doc = missing.open('A.java', classWith('a'));
    await missing.tick(QUIET + COOL * 6);
    expect(missing.claude.calls).toEqual([]);
    expect(missing.assembly.live.gate().reason).toBe('credential-missing');
    expect(
      missing.assembly.scheduler.fileState(W, doc.fileUri)?.waitingFor,
    ).toBe('live');
    missing.shutdown();

    const rejected = startE2E({
      script: {
        abstraction: {
          kind: 'reject',
          error: new LiveCallError('auth', 'HTTP 401'),
        },
      },
    });
    const first = rejected.open('A.java', classWith('a'));
    await analyse(rejected);
    expect(rejected.assembly.live.gate().reason).toBe('credential-invalid');
    expect(rejected.cached(first)).toBe(false);
    rejected.edit(first, classWith('b')); // new content waits; it isn't sent
    await rejected.tick(QUIET + COOL * 6);
    expect(rejected.started()).toBe(1);
    rejected.shutdown();
  });

  it('E2E-24 a result from an earlier detector version is neither shown nor reused', async () => {
    const e2e = startE2E({ mode: 'mock' });
    const doc = e2e.open('MultiType.java');
    await analyse(e2e);
    await e2e.tick(5000);
    await flush(20);
    expect(e2e.started()).toBe(1);
    expect(e2e.visible(doc).length).toBeGreaterThan(0);
    expect(e2e.visible(doc).every((s) => s.mock)).toBe(true);

    e2e.assembly.mock.setVersion('mock-e2e-2');
    expect(e2e.visible(doc)).toEqual([]); // stale the moment the version changes
    e2e.events.rescan([doc]); // as the version tracker does
    // The re-analysis waits out the first one's cooldown, then the mock's 2 s delay.
    await e2e.tick(COOL + 5000);
    await flush(20);
    expect(e2e.started()).toBe(2); // the old version's cache entry wasn't reused
    expect(e2e.assembly.detector.version).toBe('mock:mock-e2e-2');
    expect(e2e.visible(doc).length).toBeGreaterThan(0); // current again, for the new version
    e2e.shutdown();
  });
});

describe('end to end: suggestions are current, isolated and loop-free (card 18 US4)', () => {
  it('E2E-30 a fresh result and a cache hit of the same content give identical suggestions', async () => {
    const fresh = startE2E({ script: ABSTRACTION });
    const doc = fresh.open('MultiType.java');
    await analyse(fresh);
    const fromDetector = fresh.visible(doc);
    expect(fresh.latest(doc)?.source).toBe('detector');

    const reloaded = fresh.restart();
    const again = reloaded.open('MultiType.java');
    await analyse(reloaded);
    expect(reloaded.latest(again)?.source).toBe('cache');
    expect(reloaded.visible(again)).toEqual(fromDetector);
    reloaded.shutdown();
  });

  it('E2E-31 after a change, nothing is drawn, and a click on an old hint previews nothing', async () => {
    const e2e = startE2E({ script: ABSTRACTION });
    const doc = e2e.open('MultiType.java');
    await analyse(e2e);
    const [line] = e2e.visible(doc).map((s) => s.line);

    // The document changes before the hint is redrawn, or before it is clicked.
    e2e.edit(doc, `${doc.getText()}\n// note`);
    const edited = doc.getText();
    expect(e2e.visible(doc)).toEqual([]);
    expect(await e2e.click(doc, line)).toBe('stale');
    expect(doc.getText()).toBe(edited);
    expect(e2e.pendingIds(doc)).toEqual([]);

    // The detector version changes before the click.
    const other = e2e.open('Nested.java');
    await e2e.tick(COOL + QUIET);
    await flush(50);
    const [otherLine] = e2e.visible(other).map((s) => s.line);
    e2e.assembly.detector.setMode('mock');
    expect(e2e.visible(other)).toEqual([]);
    expect(await e2e.click(other, otherLine)).toBe('stale');
    expect(e2e.pendingIds(other)).toEqual([]);
    e2e.shutdown();
  });

  it('E2E-32 previews in two files stay isolated through accept and dismiss', async () => {
    const e2e = startE2E({ script: ABSTRACTION });
    const a = e2e.open('MultiType.java');
    const b = e2e.open('Nested.java');
    await analyse(e2e);
    expect(await e2e.click(a, e2e.visible(a)[0].line)).toBe('previewed');
    expect(await e2e.click(b, e2e.visible(b)[0].line)).toBe('previewed');
    const bText = b.getText();
    const bIds = e2e.pendingIds(b);

    e2e.accept(a, e2e.pendingIds(a)[0]);
    expect(e2e.pendingIds(b)).toEqual(bIds);
    expect(b.getText()).toBe(bText);

    // Dismissing B's preview deletes only B's lines; A keeps its accepted text.
    const aAccepted = a.getText();
    e2e.dismiss(b, bIds[0]);
    expect(a.getText()).toBe(aAccepted);
    expect(b.getText()).toBe(fixture('Nested.java'));
    expect(e2e.pendingIds(a)).toEqual([]);
    expect(e2e.pendingIds(b)).toEqual([]);
    e2e.shutdown();
  });

  it('E2E-33 undo, close and accept each cause at most one analysis once the last preview resolves', async () => {
    const e2e = startE2E({ script: ABSTRACTION });
    const doc = e2e.open('MultiType.java');
    const original = doc.getText();
    await analyse(e2e);
    const [first, second] = e2e.visible(doc).map((s) => s.line);

    // Undo a preview: it is invalidated (not handled), and the original content is a cache hit.
    expect(await e2e.click(doc, first)).toBe('previewed');
    await e2e.tick(COOL * 3);
    e2e.edit(doc, original);
    await analyse(e2e);
    expect(e2e.pendingIds(doc)).toEqual([]);
    expect(e2e.started()).toBe(1);
    expect(e2e.visible(doc).map((s) => s.line)).toContain(first);

    // Close without saving, then reopen from disk: no analysis loop, the cache answers.
    expect(await e2e.click(doc, second)).toBe('previewed');
    e2e.close(doc);
    const reopened = e2e.open('MultiType.java', original);
    await analyse(e2e);
    expect(e2e.started()).toBe(1);
    expect(e2e.visible(reopened).map((s) => s.line)).toContain(second);

    // Accept: one analysis of the accepted content, and nothing after it.
    expect(await e2e.click(reopened, second)).toBe('previewed');
    e2e.accept(reopened, e2e.pendingIds(reopened)[0]);
    await e2e.tick(COOL + QUIET);
    await flush(50);
    expect(e2e.started()).toBe(2);
    await e2e.tick(COOL * 6);
    expect(e2e.started()).toBe(2);
    e2e.shutdown();
  });
});
