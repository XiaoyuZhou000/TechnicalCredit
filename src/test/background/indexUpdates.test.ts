import type { OutlineResult } from '@/context/javaParser';
import { extractOutline } from '@/context/javaParser';
import { initParser } from '@/test/context/parserSetup';
import {
  closeNotice,
  fileUri,
  javaFile,
  makeIndex,
  memoryDisk,
  outcomes,
  snapshot,
  ROOT,
  ROOT2,
} from '@/test/background/memoryWorkspace';

/** Card 19, US4: the index stays current as files change, one parse per change. */

beforeAll(() => {
  initParser();
});

const A = fileUri('a/A.java');
const B = fileUri('p/Q.java');
const QB = javaFile({ pkg: 'p', types: ['Q'] });
const IMPORTS_Q = javaFile({ pkg: 'a', imports: ['p.Q'], types: ['A'] });

async function withAOpen(files: Record<string, string> = { [B]: QB }) {
  const made = makeIndex(memoryDisk(files));
  await made.scanAll();
  made.index.submit(snapshot(A, IMPORTS_Q));
  await made.index.settled();
  return made;
}

describe('US4 stay current', () => {
  it('follows an unsaved rename in an open B before any save', async () => {
    const { index } = await withAOpen();
    index.submit(snapshot(B, javaFile({ pkg: 'p', types: ['R'] })));
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'unresolved', null]]);
    expect(index.importersOf(B).importers).toEqual([]);
  });

  it('returns B to its disk version when it closes without saving', async () => {
    const { index } = await withAOpen();
    index.submit(snapshot(B, javaFile({ pkg: 'p', types: ['R'] })));
    await index.settled();
    index.closed(closeNotice(B));
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'resolved', B]]);
  });

  it('turns ambiguous when a second declaration appears, and resolves again when it goes', async () => {
    const C = fileUri('other/Q.java');
    const { index, disk } = await withAOpen();
    disk.files.set(C, QB);
    index.fileCreated(ROOT, C);
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'ambiguous', null]]);
    expect(index.resolutionOf(A)?.resolutions[0]?.candidates).toEqual([C, B]);
    disk.files.delete(C);
    index.removed(C);
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'resolved', B]]);
  });

  it('moves every relation to a renamed or moved file', async () => {
    const moved = fileUri('elsewhere/deep/Q.java');
    const { index, disk } = await withAOpen();
    disk.files.delete(B);
    disk.files.set(moved, QB);
    index.removed(B);
    index.fileCreated(ROOT, moved);
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'resolved', moved]]);
    expect(index.importersOf(B).importers).toEqual([]);
    expect(index.importersOf(moved).importers).toEqual([A]);
  });

  it('gives unresolved, or external once no file declares the package, after a delete', async () => {
    const R = fileUri('p/R.java');
    const { index, disk } = await withAOpen({
      [B]: QB,
      [R]: javaFile({ pkg: 'p', types: ['R'] }),
    });
    disk.files.delete(B);
    index.removed(B);
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'unresolved', null]]);
    disk.files.delete(R);
    index.removed(R);
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'external', null]]);
    expect(index.importersOf(B).importers).toEqual([]);
  });

  it('removes a deleted folder by prefix, and a removed workspace folder entirely', async () => {
    const inV = fileUri('p/Q.java', ROOT2);
    const made = makeIndex(memoryDisk({ [inV]: QB }));
    await made.scanAll();
    made.index.submit(snapshot(A, IMPORTS_Q));
    await made.index.settled();
    expect(outcomes(made.index, A)).toEqual([['p.Q', 'resolved', inV]]);
    made.index.folderRemoved(ROOT2);
    await made.index.settled();
    expect(outcomes(made.index, A)).toEqual([['p.Q', 'external', null]]);

    const { index } = await withAOpen();
    index.removed(fileUri('p'));
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'external', null]]);
  });

  it('picks up an unsaved new import', async () => {
    const { index } = await withAOpen();
    const other = fileUri('a/Other.java');
    index.submit(snapshot(other, javaFile({ pkg: 'a', types: ['Other'] })));
    await index.settled();
    expect(index.importersOf(B).importers).toEqual([A]);
    index.submit(snapshot(other, javaFile({ pkg: 'a', imports: ['p.Q'] })));
    await index.settled();
    expect(index.importersOf(B).importers).toEqual([A, other]);
  });

  it('parses exactly one file per change, and never re-reads a file that is open (SC-003)', async () => {
    const C = fileUri('c/C.java');
    const { index, disk } = await withAOpen();
    const parses = (): number => index.status().parses;
    let before = parses();
    index.submit(snapshot(A, javaFile({ pkg: 'a', imports: [] })));
    await index.settled();
    expect(parses() - before).toBe(1);

    before = parses();
    disk.files.set(C, javaFile({ pkg: 'c', types: ['C'] }));
    index.fileCreated(ROOT, C);
    await index.settled();
    expect(parses() - before).toBe(1);

    before = parses();
    disk.files.set(C, javaFile({ pkg: 'c', types: ['C', 'D'] }));
    index.fileChanged(C);
    await index.settled();
    expect(parses() - before).toBe(1);

    before = parses();
    const reads = disk.readCount(A);
    index.fileChanged(A);
    await index.settled();
    expect(parses() - before).toBe(0);
    expect(disk.readCount(A)).toBe(reads);

    before = parses();
    index.submit(
      snapshot(A, javaFile({ pkg: 'a', imports: [] }), { trigger: 'save' }),
    );
    await index.settled();
    expect(parses() - before).toBe(0); // a repeat costs a hash, not a parse

    before = parses();
    disk.files.set(A, javaFile({ pkg: 'a', imports: ['p.Q'] }));
    index.closed(closeNotice(A));
    await index.settled();
    expect(parses() - before).toBe(1);

    before = parses();
    index.removed(C);
    await index.settled();
    expect(parses() - before).toBe(0);
  });

  it('indexes a burst at its latest version, in fewer parses than events', async () => {
    const { index } = await withAOpen();
    const before = index.status().parses;
    for (let i = 0; i < 10; i++) {
      const imports = i === 9 ? ['p.Q', 'x.Last'] : ['p.Q'];
      index.submit(snapshot(A, javaFile({ pkg: 'a', imports, body: ` ${i}` })));
    }
    await index.settled();
    expect(outcomes(index, A).map(([name]) => name)).toEqual(['p.Q', 'x.Last']);
    expect(index.status().parses - before).toBeLessThan(10);
  });

  it('never lets a late parse of an older version overwrite a newer entry', async () => {
    const releases: (() => void)[] = [];
    const slowFirst = (source: string): Promise<OutlineResult> => {
      if (source.includes('slow')) {
        return new Promise((resolve) => {
          releases.push(() => void extractOutline(source).then(resolve));
        });
      }
      return extractOutline(source);
    };
    const made = makeIndex(memoryDisk({ [B]: QB }), { outline: slowFirst });
    await made.scanAll();
    made.index.submit(
      snapshot(
        A,
        javaFile({
          pkg: 'a',
          imports: ['old.Gone'],
          types: ['A'],
          body: ' /* slow */',
        }),
      ),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(releases).toHaveLength(1); // the older version's parse is in flight
    made.index.submit(snapshot(A, IMPORTS_Q));
    for (const release of releases.splice(0)) {
      release();
    }
    await made.index.settled();
    expect(outcomes(made.index, A)).toEqual([['p.Q', 'resolved', B]]);
  });
});
