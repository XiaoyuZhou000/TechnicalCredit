import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_QUIET_MS,
} from '@/background/scheduler/scheduler';
import {
  FAKED_INTERNAL_MODULES,
  flush,
  startE2E,
  W,
  type E2E,
} from '@/test/background/endToEndHarness';
import { initParser } from '@/test/context/parserSetup';
import { answer, candidate } from '@/test/detection/fakeClaude';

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
