import {
  resolveImports,
  type DeclarationTable,
} from '@/background/imports/resolveImports';
import type { IndexedImport } from '@/background/imports/types';

/** Card 19: the pure resolution rules (research R6). Offline, no parser needed. */

const A = 'file:///w/a/A.java';
const B = 'file:///w/p/Q.java';
const C = 'file:///v/p/Q.java';

function table(
  declarations: Record<string, readonly string[]>,
  packages: readonly string[] = [],
): DeclarationTable {
  const counts = new Map<string, number>();
  for (const name of packages) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return {
    byName: new Map(Object.entries(declarations)),
    packages: counts,
  };
}

function single(name: string, line = 0): IndexedImport {
  return { kind: 'single', name, line };
}

describe('US1 resolution', () => {
  it('resolves an explicit import to the one file declaring it', () => {
    const [r] = resolveImports(
      A,
      [single('p.Q')],
      table({ 'p.Q': [B] }, ['p']),
    );
    expect(r).toEqual({
      name: 'p.Q',
      line: 0,
      outcome: 'resolved',
      target: B,
      candidates: [],
    });
  });

  it('keeps import order and gives the same answer every time', () => {
    const imports = [single('p.Q', 2), single('p.R', 3), single('x.Y', 4)];
    const declared = table(
      {
        'p.Q': [B],
        'p.R': ['file:///w/p/R.java'],
        'x.Y': ['file:///w/x/Y.java'],
      },
      ['p', 'p', 'x'],
    );
    const first = resolveImports(A, imports, declared);
    expect(first.map((r) => [r.name, r.line])).toEqual([
      ['p.Q', 2],
      ['p.R', 3],
      ['x.Y', 4],
    ]);
    expect(resolveImports(A, imports, declared)).toEqual(first);
  });

  it('resolves a member-type import to the file of its top-level type', () => {
    const [r] = resolveImports(
      A,
      [single('p.Outer.Inner')],
      table({ 'p.Outer': [B] }, ['p']),
    );
    expect(r?.outcome).toBe('resolved');
    expect(r?.target).toBe(B);
  });

  it('reports an import of a type the file itself declares as self', () => {
    const [r] = resolveImports(
      A,
      [single('a.A')],
      table({ 'a.A': [A] }, ['a']),
    );
    expect(r?.outcome).toBe('self');
    expect(r?.target).toBeNull();
  });

  it('never matches a default-package name', () => {
    const [r] = resolveImports(A, [single('Q')], table({}, []));
    expect(r?.outcome).toBe('external');
  });
});

describe('US2 reason kinds', () => {
  const declared = table({ 'p.Q': [B] }, ['p']);

  it('leaves a wildcard out, even when its package exists', () => {
    const [r] = resolveImports(
      A,
      [{ kind: 'wildcard', name: 'p', line: 0 }],
      declared,
    );
    expect(r?.outcome).toBe('wildcard');
  });

  it('leaves static imports out, static wildcards included', () => {
    const results = resolveImports(
      A,
      [
        { kind: 'static', name: 'p.Q.m', line: 0 },
        { kind: 'static', name: 'p.Q', line: 1 },
      ],
      declared,
    );
    expect(results.map((r) => r.outcome)).toEqual(['static', 'static']);
  });

  it('calls an import external when no indexed file declares its package', () => {
    const [r] = resolveImports(A, [single('java.util.List')], declared);
    expect(r?.outcome).toBe('external');
  });

  it('calls an import unresolved when its package is declared but the type is not', () => {
    const [r] = resolveImports(A, [single('p.Missing')], declared);
    expect(r?.outcome).toBe('unresolved');
  });

  it('decides a member-type miss by any declared prefix', () => {
    const [unresolved, external] = resolveImports(
      A,
      [single('p.Gone.Inner'), single('z.Gone.Inner')],
      declared,
    );
    expect(unresolved?.outcome).toBe('unresolved');
    expect(external?.outcome).toBe('external');
  });

  it('calls a name declared twice ambiguous and lists both candidates, sorted', () => {
    const [r] = resolveImports(
      A,
      [single('p.Q')],
      table({ 'p.Q': [B, C] }, ['p', 'p']),
    );
    expect(r?.outcome).toBe('ambiguous');
    expect(r?.target).toBeNull();
    expect(r?.candidates).toEqual([C, B]);
  });

  it('calls a name declared twice in one file ambiguous, never first-wins', () => {
    const [r] = resolveImports(
      A,
      [single('p.Q')],
      table({ 'p.Q': [B, B] }, ['p']),
    );
    expect(r?.outcome).toBe('ambiguous');
    expect(r?.candidates).toEqual([B]);
  });

  it('stops at one hop: only the file’s own imports are resolved', () => {
    const results = resolveImports(A, [single('p.Q')], declared);
    expect(results).toHaveLength(1);
  });
});
