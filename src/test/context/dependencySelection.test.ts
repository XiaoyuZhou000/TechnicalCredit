import { REASON_KINDS } from '@/background/imports/types';
import { DEFAULT_CONTEXT_LIMITS } from '@/context/dependencyContext/limits';
import {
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
