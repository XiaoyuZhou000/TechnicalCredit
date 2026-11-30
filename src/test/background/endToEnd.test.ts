import { DEFAULT_QUIET_MS } from '@/background/scheduler/scheduler';
import {
  FAKED_INTERNAL_MODULES,
  flush,
  startE2E,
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
});
