import type { IndexChange } from '@/background/imports/types';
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

/** Card 19: the workspace index end to end, with the real parser and an in-memory disk. */

beforeAll(() => {
  initParser();
});

const A = fileUri('a/A.java');
const B = fileUri('p/Q.java');

describe('US1', () => {
  it('resolves an open file’s import to the scanned file declaring it', async () => {
    const disk = memoryDisk({
      [B]: javaFile({ pkg: 'p', types: ['Q'] }),
    });
    const { index, scanAll } = makeIndex(disk);
    await scanAll();
    index.submit(
      snapshot(A, javaFile({ pkg: 'a', imports: ['p.Q'], types: ['A'] })),
    );
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'resolved', B]]);
  });

  it('lets the declaration decide, not the folder', async () => {
    const misplaced = fileUri('misc/Q.java');
    const disk = memoryDisk({
      [misplaced]: javaFile({ pkg: 'p', types: ['Q'] }),
    });
    const { index, scanAll } = makeIndex(disk);
    await scanAll();
    index.submit(snapshot(A, javaFile({ pkg: 'a', imports: ['p.Q'] })));
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'resolved', misplaced]]);
  });

  it('gives an identical answer when rebuilt from the same content (SC-005)', async () => {
    const files = {
      [B]: javaFile({ pkg: 'p', types: ['Q'] }),
      [fileUri('p/R.java')]: javaFile({ pkg: 'p', types: ['R'] }),
      [fileUri('x/Y.java')]: javaFile({ pkg: 'x', types: ['Y'] }),
    };
    const text = javaFile({
      pkg: 'a',
      imports: ['p.Q', 'p.R', 'x.Y', 'java.util.List', 'p.*'],
    });
    const views = [];
    for (let i = 0; i < 2; i++) {
      const { index, scanAll } = makeIndex(memoryDisk(files));
      await scanAll();
      index.submit(snapshot(A, text));
      await index.settled();
      views.push(index.resolutionOf(A));
    }
    expect(views[1]).toEqual(views[0]);
    expect(views[0]?.resolutions.map((r) => r.name)).toEqual([
      'p.Q',
      'p.R',
      'x.Y',
      'java.util.List',
      'p',
    ]);
  });

  it('answers nothing for a file that isn’t open', async () => {
    const disk = memoryDisk({ [B]: javaFile({ pkg: 'p', types: ['Q'] }) });
    const { index, scanAll } = makeIndex(disk);
    await scanAll();
    expect(index.resolutionOf(B)).toBeUndefined();
  });
});

describe('US2', () => {
  it('reads no file for wildcard and external imports', async () => {
    const disk = memoryDisk({
      [B]: javaFile({ pkg: 'p', types: ['Q'] }),
      [fileUri('p/R.java')]: javaFile({ pkg: 'p', types: ['R'] }),
    });
    const { index, scanAll } = makeIndex(disk);
    await scanAll();
    const before = disk.totalReads();
    index.submit(
      snapshot(A, javaFile({ pkg: 'a', imports: ['p.*', 'java.util.List'] })),
    );
    await index.settled();
    expect(outcomes(index, A).map(([, outcome]) => outcome)).toEqual([
      'wildcard',
      'external',
    ]);
    expect(disk.totalReads()).toBe(before);
  });

  it('reports incomplete answers until the scan has been applied', async () => {
    const disk = memoryDisk({ [B]: javaFile({ pkg: 'p', types: ['Q'] }) });
    const { index } = makeIndex(disk);
    index.submit(
      snapshot(A, javaFile({ pkg: 'a', imports: ['java.util.List'] })),
    );
    await index.settled();
    expect(index.resolutionOf(A)?.complete).toBe(false);
    expect(outcomes(index, A)).toEqual([['java.util.List', 'external', null]]);
    index.folderScanned(ROOT, [B], false);
    await index.settled();
    expect(index.resolutionOf(A)?.complete).toBe(true);
    expect(index.status().complete).toBe(true);
  });
});

describe('US3', () => {
  const A1 = fileUri('a/A1.java');
  const A2 = fileUri('a/A2.java');
  const A3 = fileUri('a/A3.java');

  async function threeImporters() {
    const disk = memoryDisk({ [B]: javaFile({ pkg: 'p', types: ['Q'] }) });
    const made = makeIndex(disk);
    await made.scanAll();
    made.index.submit(snapshot(A2, javaFile({ pkg: 'a', imports: ['p.Q'] })));
    made.index.submit(snapshot(A1, javaFile({ pkg: 'a', imports: ['p.Q'] })));
    made.index.submit(snapshot(A3, javaFile({ pkg: 'a', imports: ['x.Y'] })));
    await made.index.settled();
    return made;
  }

  /** The reverse relation derived from every open file's forward resolution. */
  function derived(
    index: ReturnType<typeof makeIndex>['index'],
    open: readonly string[],
  ): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const uri of open) {
      for (const r of index.resolutionOf(uri)?.resolutions ?? []) {
        if (r.outcome === 'resolved' && r.target !== null) {
          map.set(r.target, [...(map.get(r.target) ?? []), uri].sort());
        }
      }
    }
    return map;
  }

  it('lists the open files importing B, sorted', async () => {
    const { index } = await threeImporters();
    expect(index.importersOf(B).importers).toEqual([A1, A2]);
  });

  it('drops a closed file from the importers but keeps it indexed', async () => {
    const { index, disk } = await threeImporters();
    disk.files.set(A2, javaFile({ pkg: 'a', imports: ['p.Q'] }));
    const indexed = index.status().indexed;
    index.closed(closeNotice(A2));
    await index.settled();
    expect(index.importersOf(B).importers).toEqual([A1]);
    expect(index.status().indexed).toBe(indexed);
  });

  it('doesn’t list an importer whose import is ambiguous or unresolved', async () => {
    const disk = memoryDisk({
      [B]: javaFile({ pkg: 'p', types: ['Q'] }),
      [fileUri('q/Q.java', 'file:///v')]: javaFile({ pkg: 'p', types: ['Q'] }),
    });
    const { index } = makeIndex(disk);
    index.folderScanned(ROOT, [B], false);
    index.folderScanned('file:///v', [fileUri('q/Q.java', 'file:///v')], false);
    index.submit(
      snapshot(A1, javaFile({ pkg: 'a', imports: ['p.Q', 'p.Missing'] })),
    );
    await index.settled();
    expect(outcomes(index, A1).map(([, o]) => o)).toEqual([
      'ambiguous',
      'unresolved',
    ]);
    expect(index.importersOf(B).importers).toEqual([]);
  });

  it('keeps the reverse relation equal to the forward resolutions after every step (SC-004)', async () => {
    const { index } = await threeImporters();
    const open = [A1, A2, A3];
    const check = (): void => {
      const expected = derived(index, open);
      for (const uri of [B, A1, A2, A3]) {
        expect(index.importersOf(uri).importers).toEqual(
          expected.get(uri) ?? [],
        );
      }
    };
    check();
    index.submit(snapshot(A1, javaFile({ pkg: 'a', imports: [] })));
    await index.settled();
    check();
    index.submit(snapshot(A3, javaFile({ pkg: 'a', imports: ['p.Q'] })));
    await index.settled();
    check();
  });

  it('notifies once with URIs only, isolates a throwing listener, and stays quiet on no change', async () => {
    const { index } = await threeImporters();
    const changes: IndexChange[] = [];
    index.onDidChange(() => {
      throw new Error('listener bug');
    });
    const stop = index.onDidChange((change) => changes.push(change));
    index.submit(snapshot(A1, javaFile({ pkg: 'a', types: ['A1'] })));
    await index.settled();
    expect(changes).toEqual([
      { resolutionsChanged: [A1], importersChanged: [B] },
    ]);
    const parses = index.status().parses;
    index.submit(
      snapshot(A1, javaFile({ pkg: 'a', types: ['A1'], body: ' int x; ' })),
    );
    await index.settled();
    expect(index.status().parses).toBe(parses + 1); // a real edit, re-parsed
    expect(changes).toHaveLength(1); // that changed no relation
    stop();
    index.submit(snapshot(A1, javaFile({ pkg: 'a', imports: ['p.Q'] })));
    await index.settled();
    expect(changes).toHaveLength(1);
  });
});

describe('first scan (card 21, FR-023)', () => {
  it('has ended only once every folder scanned at startup has finished, and says so once', async () => {
    const disk = memoryDisk({
      [fileUri('p/Q.java')]: javaFile({ pkg: 'p', types: ['Q'] }),
    });
    const { index } = makeIndex(disk);
    const ended: number[] = [];
    index.onFirstScanEnded(() => ended.push(1));
    expect(index.firstScanEnded()).toBe(false);
    index.folderScanned(ROOT, [fileUri('p/Q.java')], false);
    await index.settled();
    expect(index.firstScanEnded()).toBe(true);
    expect(ended).toEqual([1]);
    // A later rescan of an added folder never makes it false or fires again.
    index.folderAdded(ROOT2);
    index.folderScanned(ROOT2, [], false);
    await index.settled();
    expect(index.firstScanEnded()).toBe(true);
    expect(ended).toEqual([1]);
  });

  it('has ended, even if cut short by the file bound', async () => {
    const disk = memoryDisk({
      [fileUri('p/Q.java')]: javaFile({ pkg: 'p', types: ['Q'] }),
    });
    const { index } = makeIndex(disk);
    index.folderScanned(ROOT, [fileUri('p/Q.java')], true);
    await index.settled();
    expect(index.status().complete).toBe(false);
    expect(index.firstScanEnded()).toBe(true);
  });

  it('has ended when the workspace has no folders to scan', () => {
    const { index } = makeIndex(memoryDisk());
    const ended: number[] = [];
    index.onFirstScanEnded(() => ended.push(1));
    index.noFolders();
    expect(index.firstScanEnded()).toBe(true);
    expect(ended).toEqual([1]);
    index.noFolders();
    expect(ended).toEqual([1]);
  });

  it('has ended once disposed mid-scan', () => {
    const { index } = makeIndex(memoryDisk());
    const ended: number[] = [];
    index.onFirstScanEnded(() => ended.push(1));
    index.folderScanned(ROOT, [fileUri('p/Q.java')], false);
    index.dispose();
    expect(index.firstScanEnded()).toBe(true);
    expect(ended).toEqual([1]);
  });

  it('keeps calling other listeners when one throws', () => {
    const { index } = makeIndex(memoryDisk());
    const ended: number[] = [];
    index.onFirstScanEnded(() => {
      throw new Error('listener failed');
    });
    index.onFirstScanEnded(() => ended.push(1));
    index.noFolders();
    expect(ended).toEqual([1]);
  });
});
