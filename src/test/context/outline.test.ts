import { extractOutline, type OutlineResult } from '@/context/javaParser';
import { initParser } from '@/test/context/parserSetup';

/** Card 19 (MFTC-19): the outline the workspace index reads from one parse. Offline, no Claude. */

beforeAll(() => {
  initParser();
});

type Outline = Extract<OutlineResult, { ok: true }>;

async function outlineOf(source: string): Promise<Outline> {
  const result = await extractOutline(source);
  if (!result.ok) {
    throw new Error(
      'outline unavailable: is dist/*.wasm built (npm run compile)?',
    );
  }
  return result;
}

describe('extractOutline', () => {
  it('reads the package', async () => {
    const outline = await outlineOf('package p.q;\nclass A {}\n');
    expect(outline.packageName).toBe('p.q');
    expect(outline.packageComplete).toBe(true);
  });

  it('gives null for the default package', async () => {
    const outline = await outlineOf('class A {}\n');
    expect(outline.packageName).toBeNull();
  });

  it('tells single, static and wildcard imports apart, in source order', async () => {
    const outline = await outlineOf(
      [
        'package p;',
        'import a.B;',
        'import static a.B.m;',
        'import static a.B.*;',
        'import a.*;',
        'class A {}',
      ].join('\n'),
    );
    expect(
      outline.imports.map(({ kind, name, line }) => ({ kind, name, line })),
    ).toEqual([
      { kind: 'single', name: 'a.B', line: 1 },
      { kind: 'static', name: 'a.B.m', line: 2 },
      { kind: 'static', name: 'a.B', line: 3 },
      { kind: 'wildcard', name: 'a', line: 4 },
    ]);
    expect(outline.imports.every((i) => i.complete)).toBe(true);
    expect(outline.hasSyntaxErrors).toBe(false);
  });

  it('lists every top-level type kind, records and annotation types included', async () => {
    const outline = await outlineOf(
      [
        'package p;',
        'class C { class Nested {} }',
        'interface I {}',
        'enum E { X }',
        'record R(int x) {}',
        '@interface Ann {}',
      ].join('\n'),
    );
    expect(outline.declarations.map(({ kind, name }) => [kind, name])).toEqual([
      ['class', 'C'],
      ['interface', 'I'],
      ['enum', 'E'],
      ['record', 'R'],
      ['annotation', 'Ann'],
    ]);
  });

  it('marks a broken import incomplete and reports the syntax error', async () => {
    const outline = await outlineOf('import a.B\nclass A {}\n');
    expect(outline.hasSyntaxErrors).toBe(true);
    expect(outline.imports).toEqual([
      { kind: 'single', name: 'a.B', line: 0, complete: false },
    ]);
  });

  it('keeps complete imports complete when an error sits elsewhere', async () => {
    const outline = await outlineOf(
      'import a.B;\nclass A {\n  void m() { int x = ; }\n}\n',
    );
    expect(outline.hasSyntaxErrors).toBe(true);
    expect(outline.imports).toEqual([
      { kind: 'single', name: 'a.B', line: 0, complete: true },
    ]);
  });

  it('accepts an empty file', async () => {
    const outline = await outlineOf('');
    expect(outline).toEqual({
      ok: true,
      packageName: null,
      packageComplete: false,
      imports: [],
      declarations: [],
      hasSyntaxErrors: false,
    });
  });

  it('counts lines in the original text, without trimming', async () => {
    const outline = await outlineOf('\n\n   package p;\n\nimport a.B;\n');
    expect(outline.packageName).toBe('p');
    expect(outline.imports[0]?.line).toBe(4);
  });
});
