import { typeKeysFor } from '@/background/suggestions/typeKeys';
import {
  formatTCComment,
  MOCK_SUGGESTION_COMMENT,
} from '@/comment/formatComment';
import { initParser } from '@/test/context/parserSetup';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 17 (ARCHITECTURE.md, "Background suggestions (card 17)"): a key per type that changes
 * only when the type's own code changes, so a handled finding stays hidden until then.
 */

beforeAll(() => {
  initParser();
});

const SOURCE = `package demo;

public class A {
  void a() {}

  static class Inner {}
}

class B {
  void b() {}
}
`;

describe('typeKeysFor', () => {
  it('gives each top-level type its own key, on its declaration line', async () => {
    const keys = await typeKeysFor(SOURCE, 'A.java');
    expect(keys.get(2)).toBeDefined();
    expect(keys.get(8)).toBeDefined();
    expect(keys.get(2)).not.toBe(keys.get(8));
  });

  it("keeps a type's key when comment lines are inserted above it", async () => {
    const before = await typeKeysFor(SOURCE, 'A.java');
    const commented = SOURCE.replace(
      'class B {',
      `${MOCK_SUGGESTION_COMMENT}\n// reviewed\nclass B {`,
    );
    const after = await typeKeysFor(commented, 'A.java');
    // B moved down two lines; its key is the same.
    expect(after.get(10)).toBe(before.get(8));
    expect(after.get(2)).toBe(before.get(2));
  });

  it('falls back to line keys once a TC annotation is inserted, since its form is not valid Java', async () => {
    // Known issue 37: `@TechnicalCredit({ … })` is not Java annotation syntax, so the file no
    // longer parses; the real detector then skips it, and no new finding is delivered for it.
    const annotation = formatTCComment(
      {
        is_tc_candidate: true,
        category: 'modularity',
        benefit: 'b',
        conditions: 'c',
        signals: ['s'],
        not_tc_reason: null,
      },
      '',
    );
    const labelled = SOURCE.replace('class B {', `${annotation}\nclass B {`);
    const keys = await typeKeysFor(labelled, 'A.java');
    expect([...keys.values()].every((key) => key.startsWith('line:'))).toBe(
      true,
    );
  });

  it("changes a type's key when its code changes, and only that type's", async () => {
    const before = await typeKeysFor(SOURCE, 'A.java');
    const edited = SOURCE.replace('void b() {}', 'void b() { int x; }');
    const after = await typeKeysFor(edited, 'A.java');
    expect(after.get(8)).not.toBe(before.get(8));
    expect(after.get(2)).toBe(before.get(2));
  });

  it('falls back to the line text for a nested type, or when the file has syntax errors', async () => {
    const keys = await typeKeysFor(SOURCE, 'A.java');
    expect(keys.get(5)).toBeDefined();

    const broken = SOURCE.replace('void b() {}', 'void b( {');
    const fallback = await typeKeysFor(broken, 'A.java');
    expect(fallback.get(8)).toBeDefined();
    expect(fallback.get(8)).toBe(
      (
        await typeKeysFor(
          broken.replace('void a() {}', 'void a() { int z; }'),
          'A.java',
        )
      ).get(8),
    );
  });
});
