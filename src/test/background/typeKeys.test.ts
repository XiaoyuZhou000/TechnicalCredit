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
    expect(after.get(10)).toEqual(before.get(8));
    expect(after.get(2)).toEqual(before.get(2));
  });

  it("keeps a type's key when its TC annotation or mock marker is inserted above it (PR #22 review)", async () => {
    // Known issue 37: the annotation's form isn't valid Java, so it is blanked before parsing;
    // otherwise every key would fall back to a line key and Accept would lose its identity.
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
      'single-file-no-imports',
    );
    const before = await typeKeysFor(SOURCE, 'A.java');
    const inserted = annotation.split('\n').length + 1;
    const labelled = SOURCE.replace(
      'class B {',
      `${MOCK_SUGGESTION_COMMENT}\n${annotation}\nclass B {`,
    );
    const after = await typeKeysFor(labelled, 'A.java');
    expect(after.get(8 + inserted)).toEqual(before.get(8));
    expect(after.get(8 + inserted)?.key.startsWith('type:')).toBe(true);
    expect(after.get(2)).toEqual(before.get(2));
  });

  it.each(['multi-file', 'single-file', 'single-file-no-imports'] as const)(
    "keeps a type's key whatever mode its annotation records (card 25, %s)",
    async (mode) => {
      const result = {
        is_tc_candidate: true,
        category: 'modularity' as const,
        benefit: 'b',
        conditions: 'c',
        signals: ['s'],
        not_tc_reason: null,
      };
      const before = await typeKeysFor(SOURCE, 'A.java');
      const annotation = formatTCComment(result, '', mode);
      const inserted = annotation.split('\n').length;
      const after = await typeKeysFor(
        SOURCE.replace('class B {', `${annotation}\nclass B {`),
        'A.java',
      );
      expect(after.get(8 + inserted)).toEqual(before.get(8));
      expect(after.get(8 + inserted)?.key.startsWith('type:')).toBe(true);
    },
  );

  it('ignores a labeling block inside a type, and blank or reindented lines', async () => {
    const before = await typeKeysFor(SOURCE, 'A.java');
    const annotation = formatTCComment(
      {
        is_tc_candidate: true,
        category: 'abstraction',
        benefit: 'b',
        conditions: 'c',
        signals: ['s'],
        not_tc_reason: null,
      },
      '  ',
      'multi-file',
    );
    const nested = SOURCE.replace(
      '  static class Inner {}',
      `${annotation}\n\n    static class Inner {}`,
    );
    const after = await typeKeysFor(nested, 'A.java');
    expect(after.get(2)?.key).toBe(before.get(2)?.key);
  });

  it('records the line key as the fallback of every type key', async () => {
    const keys = await typeKeysFor(SOURCE, 'A.java');
    const broken = await typeKeysFor(
      SOURCE.replace('void a() {}', 'void a( {'),
      'A.java',
    );
    expect(broken.get(8)?.key).toBe(keys.get(8)?.fallback);
  });

  it("changes a type's key when its code changes, and only that type's", async () => {
    const before = await typeKeysFor(SOURCE, 'A.java');
    const edited = SOURCE.replace('void b() {}', 'void b() { int x; }');
    const after = await typeKeysFor(edited, 'A.java');
    expect(after.get(8)).not.toEqual(before.get(8));
    expect(after.get(2)).toEqual(before.get(2));
  });

  it('falls back to the line text for a nested type, or when the file has syntax errors', async () => {
    const keys = await typeKeysFor(SOURCE, 'A.java');
    expect(keys.get(5)).toBeDefined();

    const broken = SOURCE.replace('void b() {}', 'void b( {');
    const fallback = await typeKeysFor(broken, 'A.java');
    expect(fallback.get(8)).toBeDefined();
    expect(fallback.get(8)).toEqual(
      (
        await typeKeysFor(
          broken.replace('void a() {}', 'void a() { int z; }'),
          'A.java',
        )
      ).get(8),
    );
  });
});
