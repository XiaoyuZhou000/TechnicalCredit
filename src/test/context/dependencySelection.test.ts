import { REASON_KINDS } from '@/background/imports/types';
import { DEFAULT_CONTEXT_LIMITS } from '@/context/dependencyContext/limits';
import {
  describeSelection,
  selectDependencies,
  type ImportSource,
} from '@/context/dependencyContext/select';
import { INDEX_REASONS } from '@/context/dependencyContext/types';
import { fileUri, ROOT } from '@/test/background/memoryWorkspace';
import { initParser } from '@/test/context/parserSetup';
import {
  AUDIT,
  ORDER,
  REPOSITORY,
  SERVICE,
  oneHopWorkspace,
  type OneHopWorkspace,
} from '@/test/context/oneHopWorkspace';

/** Card 20: choosing A's one-hop dependencies from the index (FR-006 to FR-009, research R1). */

beforeAll(() => {
  initParser();
});

function target(ws: OneHopWorkspace, uri = SERVICE) {
  return { fileUri: uri, contentHash: ws.hash(ws.files.get(uri) ?? '') };
}

/** An index that records every call, for proving that nothing was read. */
function spyOn(source: ImportSource): {
  source: ImportSource;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    source: {
      entryOf: (uri) => {
        calls.push('entryOf');
        return source.entryOf(uri);
      },
      resolutionOf: (uri) => {
        calls.push('resolutionOf');
        return source.resolutionOf(uri);
      },
      status: () => {
        calls.push('status');
        return source.status();
      },
    },
  };
}

describe('selectDependencies (US1)', () => {
  it('chooses A’s resolved workspace imports, in first-import order, with the index’s hashes', async () => {
    const ws = await oneHopWorkspace();
    const { selection } = selectDependencies(
      target(ws),
      'oneHopImports',
      ws.source,
      DEFAULT_CONTEXT_LIMITS,
    );
    expect(selection?.candidates).toEqual([
      {
        uri: ORDER,
        contentHash: ws.index.entryOf(ORDER)?.contentHash,
        workspaceId: ROOT,
        firstImportLine: 2,
      },
      {
        uri: REPOSITORY,
        contentHash: ws.index.entryOf(REPOSITORY)?.contentHash,
        workspaceId: ROOT,
        firstImportLine: 3,
      },
    ]);
    expect(selection?.scope).toBe('oneHopImports');
  });

  it('merges two imports that resolve to one file, at the first import’s line', async () => {
    const OUTER = fileUri('p/Outer.java');
    const USER = fileUri('q/User.java');
    const user =
      'package q;\n\nimport p.Outer;\nimport p.Outer.Inner;\n\npublic class User {}\n';
    const ws = await oneHopWorkspace({
      [OUTER]:
        'package p;\n\npublic class Outer {\n  public static class Inner {}\n}\n',
    });
    await ws.open(USER, user);
    const { selection } = selectDependencies(
      { fileUri: USER, contentHash: ws.hash(user) },
      'oneHopImports',
      ws.source,
      DEFAULT_CONTEXT_LIMITS,
    );
    expect(
      selection?.candidates.map((c) => [c.uri, c.firstImportLine]),
    ).toEqual([[OUTER, 2]]);
  });

  it('never chooses a dependency of a dependency', async () => {
    const ws = await oneHopWorkspace();
    const { selection } = selectDependencies(
      target(ws),
      'oneHopImports',
      ws.source,
      DEFAULT_CONTEXT_LIMITS,
    );
    expect(selection?.candidates.map((c) => c.uri)).not.toContain(AUDIT);
  });

  it('records whether the index was complete', async () => {
    const ws = await oneHopWorkspace();
    const { selection } = selectDependencies(
      target(ws),
      'oneHopImports',
      ws.source,
      DEFAULT_CONTEXT_LIMITS,
    );
    expect(selection?.indexIncomplete).toBe(!ws.index.status().complete);
  });

  it('is synchronous', async () => {
    const ws = await oneHopWorkspace();
    const outcome = selectDependencies(
      target(ws),
      'oneHopImports',
      spyOn(ws.source).source,
      DEFAULT_CONTEXT_LIMITS,
    );
    expect(outcome).not.toBeInstanceOf(Promise);
    expect(outcome.selection).toBeDefined();
  });
});

describe('index reasons', () => {
  it('match card 19’s reason kinds, in the same order', () => {
    expect([...INDEX_REASONS]).toEqual([...REASON_KINDS]);
  });
});

describe('the single-file path (US2)', () => {
  it('reads nothing from the index under current-file scope', async () => {
    const ws = await oneHopWorkspace();
    const spy = spyOn(ws.source);
    expect(
      selectDependencies(
        target(ws),
        'currentFile',
        spy.source,
        DEFAULT_CONTEXT_LIMITS,
      ),
    ).toEqual({ selection: undefined, report: undefined });
    expect(spy.calls).toEqual([]);
  });

  it('selects nothing when every import is external, wildcard, static, unresolved, ambiguous or self', async () => {
    const A = fileUri('only/Skipped.java');
    const text = [
      'package only;',
      '',
      'import java.util.List;',
      'import domain.*;',
      'import static domain.Order.lineCount;',
      'import domain.Missing;',
      'import only.Skipped;',
      '',
      'public class Skipped {}',
      '',
    ].join('\n');
    const ws = await oneHopWorkspace();
    await ws.open(A, text);
    const { selection, report } = selectDependencies(
      { fileUri: A, contentHash: ws.hash(text) },
      'oneHopImports',
      ws.source,
      DEFAULT_CONTEXT_LIMITS,
    );
    expect(selection).toBeUndefined();
    expect(report).toMatchObject({ selected: 0, indexBehind: false });
  });

  it('selects nothing for a file with no imports', async () => {
    const A = fileUri('plain/Plain.java');
    const text = 'package plain;\n\npublic class Plain {}\n';
    const ws = await oneHopWorkspace();
    await ws.open(A, text);
    expect(
      selectDependencies(
        { fileUri: A, contentHash: ws.hash(text) },
        'oneHopImports',
        ws.source,
        DEFAULT_CONTEXT_LIMITS,
      ).selection,
    ).toBeUndefined();
  });

  it('selects nothing while the index is behind the analysed content (research R3)', async () => {
    const ws = await oneHopWorkspace();
    const { selection, report } = selectDependencies(
      { fileUri: SERVICE, contentHash: 'f'.repeat(64) },
      'oneHopImports',
      ws.source,
      DEFAULT_CONTEXT_LIMITS,
    );
    expect(selection).toBeUndefined();
    expect(report?.indexBehind).toBe(true);
  });
});

describe('omissions at selection (US3)', () => {
  it('counts each import the index left out under its reason kind', async () => {
    const A = fileUri('only/Mixed.java');
    const text = [
      'package only;',
      '',
      'import domain.Order;',
      'import java.util.List;',
      'import domain.*;',
      'import static domain.Order.lineCount;',
      'import domain.Missing;',
      'import dup.Thing;',
      'import only.Mixed;',
      '',
      'public class Mixed {}',
      '',
    ].join('\n');
    const ws = await oneHopWorkspace({
      [fileUri('dup1/Thing.java')]: 'package dup;\npublic class Thing {}\n',
      [fileUri('dup2/Thing.java')]: 'package dup;\npublic class Thing {}\n',
    });
    await ws.open(A, text);
    const { selection } = selectDependencies(
      { fileUri: A, contentHash: ws.hash(text) },
      'oneHopImports',
      ws.source,
      DEFAULT_CONTEXT_LIMITS,
    );
    expect(selection?.candidates.map((c) => c.uri)).toEqual([ORDER]);
    expect(selection?.omitted).toEqual({
      wildcard: 1,
      static: 1,
      external: 1,
      unresolved: 1,
      ambiguous: 1,
      self: 1,
    });
  });

  it('keeps the first eight resolved files and counts the rest as file-limit', async () => {
    const extra: Record<string, string> = {};
    const imports: string[] = [];
    for (let i = 0; i < 10; i++) {
      extra[fileUri(`many/T${i}.java`)] =
        `package many;\npublic class T${i} {}\n`;
      imports.push(`import many.T${i};`);
    }
    const A = fileUri('only/Wide.java');
    const text = `package only;\n\n${imports.join('\n')}\n\npublic class Wide {}\n`;
    const ws = await oneHopWorkspace(extra);
    await ws.open(A, text);
    const { selection, report } = selectDependencies(
      { fileUri: A, contentHash: ws.hash(text) },
      'oneHopImports',
      ws.source,
      DEFAULT_CONTEXT_LIMITS,
    );
    expect(selection?.candidates.map((c) => c.uri)).toEqual(
      [0, 1, 2, 3, 4, 5, 6, 7].map((i) => fileUri(`many/T${i}.java`)),
    );
    expect(selection?.omitted).toEqual({ 'file-limit': 2 });
    expect(report?.selected).toBe(8);
  });
});

describe('the selection log line (US3, FR-030)', () => {
  const LINE =
    /^context \S+: selected=\d+( omitted( [a-z-]+=\d+)+)?( index behind| index incomplete)?$/;

  it('carries counts and flags only', async () => {
    const ws = await oneHopWorkspace();
    const { report } = selectDependencies(
      target(ws),
      'oneHopImports',
      ws.source,
      DEFAULT_CONTEXT_LIMITS,
    );
    if (report === undefined) {
      throw new Error('expected a report');
    }
    const line = describeSelection(SERVICE, report);
    expect(line).toMatch(LINE);
    expect(line).toBe(`context ${SERVICE}: selected=2 omitted external=1`);
    for (const name of ['Order', 'OrderRepository', 'java.util', 'List']) {
      expect(line.replace(SERVICE, '')).not.toContain(name);
    }
  });

  it('says when the index is behind', () => {
    expect(
      describeSelection(SERVICE, {
        selected: 0,
        omitted: {},
        indexBehind: true,
        indexIncomplete: true,
      }),
    ).toBe(`context ${SERVICE}: selected=0 index behind`);
  });
});
