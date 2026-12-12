import type { DiskReader } from '@/background/imports/types';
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

describe('US4 workspace folder removal (PR #26 review)', () => {
  const A2 = fileUri('a/A.java', ROOT2);
  const QW = fileUri('p/Q.java');

  it('cancels a queued scan of a removed folder', async () => {
    const { index } = makeIndex(memoryDisk({ [QW]: QB }));
    index.submit(snapshot(A2, IMPORTS_Q, { root: ROOT2 }));
    index.folderScanned(ROOT, [QW], false);
    index.folderRemoved(ROOT);
    await index.settled();
    expect(index.entryOf(QW)).toBeUndefined();
    expect(outcomes(index, A2)).toEqual([['p.Q', 'external', null]]);
  });

  it('drops an in-flight read of a removed folder', async () => {
    const disk = memoryDisk({ [QW]: QB });
    const held: (() => void)[] = [];
    const reader: DiskReader = {
      stat: (uri) => disk.stat(uri),
      read: (uri) =>
        new Promise((resolve) => {
          held.push(() => void disk.read(uri).then(resolve));
        }),
    };
    const { index } = makeIndex(disk, { reader });
    index.submit(snapshot(A2, IMPORTS_Q, { root: ROOT2 }));
    index.folderScanned(ROOT, [QW], false);
    for (let i = 0; i < 20 && held.length === 0; i++) {
      await Promise.resolve();
    }
    expect(held).toHaveLength(1); // the scan's read of Q is in flight
    index.folderRemoved(ROOT);
    for (const release of held.splice(0)) {
      release();
    }
    await index.settled();
    expect(index.entryOf(QW)).toBeUndefined();
    expect(outcomes(index, A2)).toEqual([['p.Q', 'external', null]]);
  });

  it('ignores a late scan or creation for a removed folder until it is added again', async () => {
    const { index } = makeIndex(memoryDisk({ [QW]: QB }));
    index.submit(snapshot(A2, IMPORTS_Q, { root: ROOT2 }));
    index.folderRemoved(ROOT);
    index.folderScanned(ROOT, [QW], false);
    index.fileCreated(ROOT, QW);
    await index.settled();
    expect(index.entryOf(QW)).toBeUndefined();
    expect(outcomes(index, A2)).toEqual([['p.Q', 'external', null]]);

    index.folderAdded(ROOT);
    index.folderScanned(ROOT, [QW], false);
    await index.settled();
    expect(outcomes(index, A2)).toEqual([['p.Q', 'resolved', QW]]);
  });

  it('forgets a truncated scan of a removed folder', async () => {
    const { index } = makeIndex(memoryDisk());
    index.folderScanned(ROOT, [], true);
    index.folderScanned(ROOT2, [], false);
    await index.settled();
    expect(index.status().complete).toBe(false);
    index.folderRemoved(ROOT);
    await index.settled();
    expect(index.status().complete).toBe(true);
  });

  it('keeps the files of a nested workspace folder when its parent is removed', async () => {
    const SUB = `${ROOT}/sub`;
    const nested = `${SUB}/p/Q.java`;
    const { index } = makeIndex(memoryDisk({ [nested]: QB }));
    index.submit(snapshot(A2, IMPORTS_Q, { root: ROOT2 }));
    // The parent's scan lists the nested folder's files too; the nested folder owns them.
    index.folderScanned(SUB, [nested], false);
    index.folderScanned(ROOT, [nested], false);
    await index.settled();
    expect(index.entryOf(nested)?.workspaceId).toBe(SUB);
    index.folderRemoved(ROOT);
    await index.settled();
    expect(index.entryOf(nested)?.workspaceId).toBe(SUB);
    expect(outcomes(index, A2)).toEqual([['p.Q', 'resolved', nested]]);
    index.folderRemoved(SUB);
    await index.settled();
    expect(index.entryOf(nested)).toBeUndefined();
  });

  describe('ownership transfer between nested folders (PR #26 review)', () => {
    const SUB = `${ROOT}/sub`;
    const nested = `${SUB}/p/Q.java`;

    it('hands a removed nested folder’s files to the parent that still contains them', async () => {
      const { index } = makeIndex(memoryDisk({ [nested]: QB }));
      index.submit(snapshot(A2, IMPORTS_Q, { root: ROOT2 }));
      index.folderScanned(ROOT, [nested], false);
      index.folderScanned(SUB, [nested], false);
      await index.settled();
      expect(index.entryOf(nested)?.workspaceId).toBe(SUB);
      index.folderRemoved(SUB);
      await index.settled();
      expect(index.entryOf(nested)?.workspaceId).toBe(ROOT);
      expect(outcomes(index, A2)).toEqual([['p.Q', 'resolved', nested]]);
      index.folderRemoved(ROOT);
      await index.settled();
      expect(index.entryOf(nested)).toBeUndefined();
    });

    it('updates the entry’s owner when a nested scan claims an unchanged file, without a parse', async () => {
      const { index } = makeIndex(memoryDisk({ [nested]: QB }));
      index.folderScanned(ROOT, [nested], false);
      await index.settled();
      expect(index.entryOf(nested)?.workspaceId).toBe(ROOT);
      const parses = index.status().parses;
      index.folderScanned(SUB, [nested], false);
      await index.settled();
      expect(index.entryOf(nested)?.workspaceId).toBe(SUB);
      expect(index.status().parses).toBe(parses);
    });

    it('drops a handed-over file the parent’s skip list excludes, and counts it', async () => {
      const TARGET = `${ROOT}/target`;
      const generated = `${TARGET}/g/G.java`;
      const { index } = makeIndex(
        memoryDisk({ [generated]: javaFile({ pkg: 'g', types: ['G'] }) }),
      );
      index.folderScanned(ROOT, [generated], false);
      index.folderScanned(TARGET, [generated], false);
      await index.settled();
      expect(index.entryOf(generated)?.workspaceId).toBe(TARGET);
      index.folderRemoved(TARGET);
      await index.settled();
      expect(index.entryOf(generated)).toBeUndefined();
      expect(index.status().skipped.excluded).toBe(1);
      index.folderRemoved(ROOT);
      await index.settled();
      expect(index.status().skipped.excluded).toBe(0);
    });

    it('drops a handed-over file the parent’s own discovery never reported, as its files.exclude would', async () => {
      const CUSTOM = `${ROOT}/custom`;
      const q = `${CUSTOM}/p/Q.java`;
      const { index } = makeIndex(memoryDisk({ [q]: QB }));
      index.submit(snapshot(A2, IMPORTS_Q, { root: ROOT2 }));
      index.folderScanned(ROOT, [], false); // the parent excludes custom/**
      index.folderScanned(CUSTOM, [q], false);
      await index.settled();
      expect(outcomes(index, A2)).toEqual([['p.Q', 'resolved', q]]);
      index.folderRemoved(CUSTOM);
      await index.settled();
      expect(index.entryOf(q)).toBeUndefined();
      expect(outcomes(index, A2)).toEqual([['p.Q', 'external', null]]);
      expect(index.status().skipped.excluded).toBe(1);
    });

    it('hands over a file created later once both folders have admitted it', async () => {
      const disk = memoryDisk();
      const { index } = makeIndex(disk);
      index.submit(snapshot(A2, IMPORTS_Q, { root: ROOT2 }));
      index.folderScanned(ROOT, [], false);
      index.folderScanned(SUB, [], false);
      await index.settled();
      disk.files.set(nested, QB);
      index.fileCreated(SUB, nested);
      index.fileCreated(ROOT, nested);
      await index.settled();
      expect(index.entryOf(nested)?.workspaceId).toBe(SUB);
      index.folderRemoved(SUB);
      await index.settled();
      expect(index.entryOf(nested)?.workspaceId).toBe(ROOT);
      expect(outcomes(index, A2)).toEqual([['p.Q', 'resolved', nested]]);
    });

    it('keeps an open file through a hand-over even if no remaining folder reported it', async () => {
      const CUSTOM = `${ROOT}/custom`;
      const q = `${CUSTOM}/p/Q.java`;
      const { index } = makeIndex(memoryDisk({ [q]: QB }));
      index.folderScanned(ROOT, [], false);
      index.folderScanned(CUSTOM, [q], false);
      index.submit(snapshot(q, QB, { root: CUSTOM }));
      await index.settled();
      index.folderRemoved(CUSTOM);
      await index.settled();
      expect(index.entryOf(q)?.workspaceId).toBe(ROOT);
    });
  });
});
