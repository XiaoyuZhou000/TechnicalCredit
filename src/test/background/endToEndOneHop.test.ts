import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_QUIET_MS,
} from '@/background/scheduler/scheduler';
import { DEFAULT_CONTEXT_LIMITS } from '@/context/dependencyContext/limits';
import {
  RECREATED_WIRING,
  flush,
  restartOneHop,
  startE2E,
  startOneHopE2E,
  W,
  type OneHopE2E,
} from '@/test/background/endToEndHarness';
import { fileUri, ROOT2 } from '@/test/background/memoryWorkspace';
import {
  AMBIGUOUS_PATH,
  ambiguous,
  CROSS_ROOT_B,
  CROSS_ROOT_PATH,
  crossRoot,
  DEPENDENCY_SECTION,
  mainWorkspace,
  MANY_NAMES,
  MANY_PATH,
  manyImports,
  NO_IMPORTS_PATH,
  noImports,
  PARTIAL,
  promptsFor,
  renamedOrder,
  sectionOf,
  SERVICE_PATH,
  SHAPES_B,
  SHAPES_PATH,
  shapes,
  summarised,
  typeLines,
} from '@/test/background/oneHopE2EFixtures';
import {
  AUDIT,
  ORDER,
  REPOSITORY,
  SERVICE,
} from '@/test/context/oneHopWorkspace';
import { initParser } from '@/test/context/parserSetup';
import { HEURISTIC_CATEGORIES } from '@/prompts/heuristics';
import { answer, candidate } from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * MFTC-24 (constitution XVI): the one-hop flow end to end, on the production assembly with the
 * real card 19 index wired as the composition root wires it (`RECREATED_WIRING`). Test names
 * carry the IDs ARCHITECTURE.md's "Verification (card 24)" cites. US1 and US2.
 */

const QUIET = DEFAULT_QUIET_MS;
const COOL = DEFAULT_COOLDOWN_MS;
const CATEGORIES = HEURISTIC_CATEGORIES.length;
/** Every type the real detector analyses gets one abstraction finding. */
const ABSTRACTION = { abstraction: answer(candidate('abstraction')) };
/** Card 25's marker for a result that summarised B: the last field of each inserted comment. */
const MULTI_FILE_MARKER = "mode: 'multi-file',";

/** The `mode: '…'` lines in a document's annotations. */
function markers(doc: { lines(): readonly string[] }): string[] {
  return doc
    .lines()
    .map((line) => line.trim())
    .filter((line) => line.startsWith("mode: '"));
}

/** Runs past the quiet period and lets the analysis and its delivery settle. */
async function analyse(e2e: OneHopE2E): Promise<void> {
  await e2e.tick(QUIET);
  await flush(50);
}

async function oneHop(files: Readonly<Record<string, string>>) {
  return startOneHopE2E({ script: ABSTRACTION, oneHop: { files } });
}

beforeAll(() => {
  initParser();
});

describe('end to end: the one-hop harness (MFTC-24)', () => {
  it('E2E-59 harness: a oneHop session wires the index as the composition root does', async () => {
    const e2e = await startOneHopE2E({ oneHop: { files: mainWorkspace() } });
    const order = e2e.open('domain/Order.java');
    e2e.edit(order, `${order.getText()}\n// edited\n`);
    await e2e.hop.index.settled();

    // The editor's event reached both sinks: the scheduler and the index.
    expect(e2e.assembly.scheduler.fileState(W, ORDER)).toBeDefined();
    expect(e2e.hop.index.entryOf(ORDER)?.source).toBe('open');
    expect(e2e.errors).toEqual([]);
    expect(RECREATED_WIRING.length).toBeGreaterThan(0);
    e2e.shutdown();

    const plain = startE2E();
    expect(plain.hop).toBeUndefined();
    plain.shutdown();
  });
});

describe('end to end: the one-hop flow (MFTC-24 US1)', () => {
  it('E2E-50 open A under one-hop scope: one analysis, B’s summaries in the input, findings on A’s lines', async () => {
    const e2e = await oneHop(mainWorkspace());
    const doc = e2e.open(SERVICE_PATH);
    await analyse(e2e);

    expect(e2e.analyses()).toBe(1);
    expect(e2e.claude.calls).toHaveLength(2 * CATEGORIES);
    const prompts = promptsFor(e2e.claude.calls, SERVICE);
    expect(prompts).toHaveLength(2 * CATEGORIES);
    for (const prompt of prompts) {
      expect(summarised(prompt)).toEqual([
        'domain/Order.java',
        'domain/OrderRepository.java',
      ]);
      // Structure, not text: B's bodies, comments and private members never reach Claude.
      expect(prompt).not.toMatch(/BODYSENTINEL|COMMENTSENTINEL|INITSENTINEL/);
    }
    expect(e2e.visible(doc).map((s) => s.line)).toEqual(
      typeLines(doc.getText()),
    );
    // B was summarised, so card 25 records the result as multi-file.
    expect(e2e.visible(doc).map((s) => s.mode)).toEqual([
      'multi-file',
      'multi-file',
    ]);
    e2e.hop.expectContextOnly([ORDER, REPOSITORY, AUDIT], doc);
    e2e.shutdown();
  });

  it('E2E-51 several target types share one context, each analysed once on its own line', async () => {
    const e2e = await oneHop(mainWorkspace());
    const doc = e2e.open(SERVICE_PATH);
    await analyse(e2e);

    const prompts = promptsFor(e2e.claude.calls, SERVICE);
    const source = (prompt: string) =>
      prompt.slice(
        prompt.indexOf('Class source:'),
        prompt.indexOf(DEPENDENCY_SECTION),
      );
    expect(
      prompts.filter((p) => source(p).includes('public class OrderService')),
    ).toHaveLength(CATEGORIES);
    expect(
      prompts.filter((p) => source(p).includes('class OrderAudit')),
    ).toHaveLength(CATEGORIES);
    expect(new Set(prompts.map(sectionOf)).size).toBe(1);
    const [service, audit] = typeLines(doc.getText());
    expect(e2e.visible(doc).map((s) => s.line)).toEqual([service, audit]);
    e2e.hop.expectContextOnly([ORDER, REPOSITORY, AUDIT], doc);
    e2e.shutdown();
  });

  it('E2E-52 nothing is created for imported files: one cache entry, for A', async () => {
    const e2e = await oneHop(mainWorkspace());
    const doc = e2e.open(SERVICE_PATH);
    await analyse(e2e);

    const keys = e2e.cacheStore.keys();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toContain(JSON.stringify(SERVICE));
    expect(e2e.assembly.scheduler.files().map((f) => f.fileUri)).toEqual([
      SERVICE,
    ]);
    e2e.hop.expectContextOnly([ORDER, REPOSITORY, AUDIT], doc);
    e2e.shutdown();
  });

  it('E2E-53 preview, accept and dismiss a one-hop hint: A changes only as chosen', async () => {
    const e2e = await oneHop(mainWorkspace());
    const doc = e2e.open(SERVICE_PATH);
    const original = doc.getText();
    await analyse(e2e);
    const [service, audit] = typeLines(original);
    expect(e2e.visible(doc).map((s) => s.line)).toEqual([service, audit]);

    // Preview: the annotation is inserted, the file is held, and every hint hides.
    expect(await e2e.click(doc, service)).toBe('previewed');
    const [id] = e2e.pendingIds(doc);
    expect(doc.getText()).toContain('@TechnicalCredit({');
    expect(markers(doc)).toEqual([MULTI_FILE_MARKER]);
    expect(e2e.visible(doc)).toEqual([]);
    await e2e.tick(COOL * 3);
    expect(e2e.started()).toBe(1);
    expect(e2e.assembly.scheduler.fileState(W, SERVICE)?.waitingFor).toBe(
      'labeling',
    );

    // Dismiss: the text is exactly as before, and the cache answers it with no new analysis.
    e2e.dismiss(doc, id);
    expect(doc.getText()).toBe(original);
    await analyse(e2e);
    expect(e2e.analyses()).toBe(1);
    expect(e2e.visible(doc).map((s) => s.line)).toEqual([audit]);
    expect(e2e.visible(doc).map((s) => s.mode)).toEqual(['multi-file']);

    // Accept keeps the annotation; the real detector then skips the file because the
    // annotation's form isn't valid Java (known issue 37), as E2E-02 asserts.
    const before = e2e.started();
    expect(await e2e.click(doc, audit)).toBe('previewed');
    e2e.accept(doc, e2e.pendingIds(doc)[0]);
    expect(doc.getText()).toContain('@TechnicalCredit({');
    expect(markers(doc)).toEqual([MULTI_FILE_MARKER]);
    await e2e.tick(COOL);
    await analyse(e2e);
    expect(e2e.started()).toBe(before + 1);
    expect(e2e.latest(doc)?.skipped).toBe('syntax-errors');
    e2e.hop.expectContextOnly([ORDER, REPOSITORY, AUDIT], doc);
    e2e.shutdown();
  });

  it('E2E-54 reopen and restart reuse the one-hop result with no call', async () => {
    const first = await oneHop(mainWorkspace());
    const doc = first.open(SERVICE_PATH);
    await analyse(first);
    const lines = first.visible(doc).map((s) => s.line);
    expect(lines).toHaveLength(2);

    first.close(doc);
    const reopened = first.open(SERVICE_PATH);
    await analyse(first);
    expect(first.started()).toBe(1);
    expect(first.visible(reopened).map((s) => s.line)).toEqual(lines);
    expect(first.visible(reopened).map((s) => s.mode)).toEqual([
      'multi-file',
      'multi-file',
    ]);

    const second = await restartOneHop(first);
    const restored = second.open(SERVICE_PATH);
    await analyse(second);
    expect(second.started()).toBe(0);
    expect(second.claude.calls).toEqual([]);
    expect(second.visible(restored).map((s) => s.line)).toEqual(lines);
    // A hit after a restart reads the mode from the stored summarised count.
    expect(second.visible(restored).map((s) => s.mode)).toEqual([
      'multi-file',
      'multi-file',
    ]);
    second.hop.expectContextOnly([ORDER, REPOSITORY, AUDIT], restored);
    second.shutdown();
  });
});

describe('end to end: only direct, explicit, resolvable imports become context (MFTC-24 US2)', () => {
  it('E2E-60 no imports: the one-hop input is byte-identical to the current-file input', async () => {
    const hop = await oneHop(noImports());
    hop.open(NO_IMPORTS_PATH);
    await analyse(hop);
    const single = await startOneHopE2E({
      script: ABSTRACTION,
      oneHop: { files: noImports(), scope: 'currentFile' },
    });
    single.open(NO_IMPORTS_PATH);
    await analyse(single);

    const uri = fileUri(NO_IMPORTS_PATH);
    expect(hop.analyses()).toBe(1);
    expect(single.analyses()).toBe(1);
    expect(promptsFor(hop.claude.calls, uri)).toHaveLength(CATEGORIES);
    expect(promptsFor(hop.claude.calls, uri)).toEqual(
      promptsFor(single.claude.calls, uri),
    );
    expect(
      promptsFor(hop.claude.calls, uri).some((p) =>
        p.includes(DEPENDENCY_SECTION),
      ),
    ).toBe(false);
    hop.shutdown();
    single.shutdown();
  });

  it('E2E-61 unresolved, ambiguous, wildcard, static, external and self imports add no summary', async () => {
    const e2e = await oneHop({ ...shapes(), ...ambiguous() });
    const doc = e2e.open(SHAPES_PATH);
    const twice = e2e.open(AMBIGUOUS_PATH);
    await analyse(e2e);

    const outcomes = (uri: string) =>
      e2e.hop.index.resolutionOf(uri)?.resolutions.map((r) => r.outcome);
    expect(outcomes(fileUri(SHAPES_PATH))).toEqual([
      'resolved',
      'unresolved',
      'wildcard',
      'static',
      'external',
      'self',
    ]);
    expect(outcomes(fileUri(AMBIGUOUS_PATH))).toEqual(['ambiguous']);

    const [prompt] = promptsFor(e2e.claude.calls, fileUri(SHAPES_PATH));
    expect(summarised(prompt)).toEqual(['domain/Ledger.java']);
    expect(prompt).toContain(
      'Omitted: wildcard=1 static=1 external=1 unresolved=1 self=1',
    );
    expect(prompt).toContain(PARTIAL);
    const [ambiguousPrompt] = promptsFor(
      e2e.claude.calls,
      fileUri(AMBIGUOUS_PATH),
    );
    // With nothing summarised the prompt carries no context at all (card 20, FR-018).
    expect(ambiguousPrompt).not.toContain(DEPENDENCY_SECTION);
    expect(e2e.analyses()).toBe(2);
    e2e.hop.expectContextOnly(
      [SHAPES_B, fileUri('domain/Dup.java'), fileUri('domain/Dup.java', ROOT2)],
      doc,
    );
    e2e.hop.expectContextOnly([], twice);
    e2e.shutdown();
  });

  it('E2E-62 one hop only: a file only B imports is never read or summarised', async () => {
    const e2e = await oneHop(mainWorkspace());
    const doc = e2e.open(SERVICE_PATH);
    await analyse(e2e);

    expect(e2e.hop.readCount(AUDIT)).toBe(0);
    expect(e2e.hop.readCount(ORDER)).toBe(1);
    expect(e2e.hop.readCount(REPOSITORY)).toBe(1);
    for (const prompt of promptsFor(e2e.claude.calls, SERVICE)) {
      expect(summarised(prompt)).not.toContain('domain/Audit.java');
    }
    e2e.hop.expectContextOnly([AUDIT], doc);
    e2e.shutdown();
  });

  it('E2E-63 a cross-root import resolves by its declarations and is summarised', async () => {
    const e2e = await oneHop(crossRoot());
    const doc = e2e.open(CROSS_ROOT_PATH, undefined, ROOT2);
    await analyse(e2e);

    expect(e2e.analyses()).toBe(1);
    const prompts = promptsFor(
      e2e.claude.calls,
      fileUri(CROSS_ROOT_PATH, ROOT2),
    );
    expect(prompts).toHaveLength(CATEGORIES);
    expect(summarised(prompts[0])).toEqual(['shared/Shared.java']);
    expect(e2e.visible(doc)).toHaveLength(1);
    e2e.hop.expectContextOnly([CROSS_ROOT_B], doc);
    e2e.shutdown();
  });

  it('E2E-64 removing an import removes its context, and B’s changes stop reaching A', async () => {
    const e2e = await oneHop(mainWorkspace());
    const doc = e2e.open(SERVICE_PATH);
    await analyse(e2e);
    expect(summarised(promptsFor(e2e.claude.calls, SERVICE)[0])).toContain(
      'domain/Order.java',
    );

    e2e.edit(doc, doc.getText().replace(/import domain\.Order;\r?\n/, ''));
    await e2e.tick(COOL);
    await analyse(e2e);
    expect(e2e.analyses()).toBe(2);
    const latest = promptsFor(e2e.claude.calls, SERVICE).slice(-CATEGORIES);
    for (const prompt of latest) {
      expect(summarised(prompt)).toEqual(['domain/OrderRepository.java']);
    }

    const queued = e2e.assembly.scheduler.dependencyStats().queued;
    await e2e.hop.write(
      ORDER,
      renamedOrder(e2e.hop.disk.files.get(ORDER) ?? ''),
    );
    await e2e.tick(QUIET + COOL);
    await flush(50);
    expect(e2e.started()).toBe(2);
    expect(e2e.assembly.scheduler.dependencyStats().queued).toBe(queued);
    e2e.hop.expectContextOnly([ORDER, REPOSITORY], doc);
    e2e.shutdown();
  });

  it('E2E-65 the context bounds hold, and what they leave out is stated', async () => {
    const e2e = await oneHop(manyImports());
    const doc = e2e.open(MANY_PATH);
    await analyse(e2e);

    const limits = DEFAULT_CONTEXT_LIMITS;
    const [prompt] = promptsFor(e2e.claude.calls, fileUri(MANY_PATH));
    const paths = summarised(prompt);
    expect(paths.length).toBeLessThanOrEqual(limits.maxFiles);
    const built = e2e.logs
      .map((line) =>
        /context .*Many\.java: built (\d+) summaries, (\d+) chars, omitted (.+)$/.exec(
          line,
        ),
      )
      .find((match) => match !== null);
    expect(built).toBeDefined();
    const [, count, chars, omitted] = built ?? [];
    expect(Number(count)).toBe(paths.length);
    expect(Number(chars)).toBeLessThanOrEqual(limits.maxTotalChars);
    // Every one of the 9 imports is either summarised or counted as omitted.
    const omittedTotal = [...omitted.matchAll(/=(\d+)/g)].reduce(
      (sum, match) => sum + Number(match[1]),
      0,
    );
    expect(paths.length + omittedTotal).toBe(MANY_NAMES.length);
    expect(prompt).toContain(`Omitted: ${omitted}`);
    expect(prompt).toContain(PARTIAL);
    for (const summary of (sectionOf(prompt) ?? '').split('\n\n').slice(1)) {
      const body = summary.split('\n').slice(1).join('\n');
      if (body.length > 0) {
        expect(body.length).toBeLessThanOrEqual(limits.maxSummaryChars);
      }
    }
    e2e.hop.expectContextOnly(
      MANY_NAMES.map((name) => fileUri(`deps/${name}.java`)),
      doc,
    );
    e2e.shutdown();
  });
});
