import { extractImports } from '@/context/buildContext';

/**
 * Tests extractImports — the pure, vscode-free context assembler.
 *
 * Scope: package/import extraction and merging.
 * WHICH constructs are TC candidates is covered in per-heuristic fixture tests.
 */

/**
 * A file with no package and no imports. Card 18 (known issue 3): this used to be read from
 * `src/test/mockCode/MockTest.java`, which was never committed, so the test always failed.
 */
const NO_IMPORTS = [
  '/** A sample class with no package or imports. */',
  'public class Sample {',
  '  private int count;',
  '',
  '  public int next() {',
  '    return ++count;',
  '  }',
  '}',
].join('\n');

describe('extractImports — a file without imports', () => {
  test('finds no imports when file has none', () => {
    const imports = extractImports(NO_IMPORTS);
    expect(imports).toEqual([]);
  });
});

describe('extractImports — package and import extraction', () => {
  test('merges package declaration as the first import line', () => {
    const imports = extractImports(
      [
        'package com.example.app;',
        '',
        'import java.util.List;',
        'import java.util.Map;',
        '',
        'class Foo {}',
      ].join('\n'),
    );

    expect(imports).toEqual([
      'package com.example.app;',
      'import java.util.List;',
      'import java.util.Map;',
    ]);
  });

  test('trims leading whitespace from import lines', () => {
    const imports = extractImports(
      '  import java.util.List;\nimport java.util.Map;',
    );
    expect(imports).toEqual([
      'import java.util.List;',
      'import java.util.Map;',
    ]);
  });
});
