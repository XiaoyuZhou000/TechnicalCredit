import type { DependencyChange } from '@/background/imports/types';
import { initParser } from '@/test/context/parserSetup';
import {
  closeNotice,
  fileUri,
  javaFile,
  makeIndex,
  memoryDisk,
  snapshot,
  ROOT,
} from '@/test/background/memoryWorkspace';

/**
 * Card 22 (research R1): the index's dependency report, with the real parser and an in-memory
 * disk. It names the open files an applied update may affect, and decides nothing.
 */

beforeAll(() => {
  initParser();
});

const A = fileUri('a/A.java');
const A2 = fileUri('a/A2.java');
const B = fileUri('p/Q.java');
const OTHER = fileUri('x/Y.java');

const B_TEXT = javaFile({ pkg: 'p', types: ['Q'] });
const B_EDITED = javaFile({ pkg: 'p', types: ['Q'], body: ' int size; ' });
const A_TEXT = javaFile({ pkg: 'a', imports: ['p.Q'], types: ['A'] });

/** A scanned workspace with A open and importing B, recording every report from then on. */
async function workspace(
  files: Record<string, string> = { [B]: B_TEXT },
  now = () => 0,
) {
  const disk = memoryDisk(files);
  const made = makeIndex(disk, { now });
  await made.scanAll();
  made.index.submit(snapshot(A, A_TEXT));
  await made.index.settled();
  const changes: DependencyChange[] = [];
  const stop = made.index.onDependencyChange((change) => changes.push(change));
  return { ...made, changes, stop };
}

describe('reported', () => {
  it('reports the importers of an open B whose content changed, at the snapshot’s time', async () => {
    const { index, changes } = await workspace();
    index.submit(snapshot(B, B_TEXT));
    await index.settled();
    changes.length = 0;
    index.submit({ ...snapshot(B, B_EDITED), observedAt: 1234 });
    await index.settled();
    expect(changes).toEqual([
      { changed: B, observedAt: 1234, dependents: [A] },
    ]);
  });

  it('reports a disk change to a closed B at the index’s now()', async () => {
    let now = 0;
    const { index, disk, changes } = await workspace(
      { [B]: B_TEXT },
      () => now,
    );
    disk.files.set(B, B_EDITED);
    now = 5000;
    index.fileChanged(B);
    await index.settled();
    expect(changes).toEqual([
      { changed: B, observedAt: 5000, dependents: [A] },
    ]);
  });

  it('reports the importers from before a delete', async () => {
    const { index, disk, changes } = await workspace();
    disk.files.delete(B);
    index.removed(B);
    await index.settled();
    expect(changes.map((c) => [c.changed, c.dependents])).toEqual([[B, [A]]]);
  });

  it('reports A when a rename moves B away', async () => {
    const moved = fileUri('q/Q.java');
    const { index, disk, changes } = await workspace();
    disk.files.delete(B);
    disk.files.set(moved, javaFile({ pkg: 'q', types: ['Q'] }));
    index.removed(B);
    index.fileCreated(ROOT, moved);
    await index.settled();
    expect(changes.map((c) => c.changed)).toEqual([B]);
    expect(changes[0]?.dependents).toEqual([A]);
  });

  it('reports A when a second declaration makes its import ambiguous', async () => {
    const twin = fileUri('copy/Q.java');
    const { index, disk, changes } = await workspace();
    disk.files.set(twin, B_TEXT);
    index.fileCreated(ROOT, twin);
    await index.settled();
    expect(changes).toEqual([
      { changed: twin, observedAt: 0, dependents: [A] },
    ]);
  });

  it('reports A when an open B is closed without saving and returns to disk', async () => {
    const { index, changes } = await workspace();
    index.submit(snapshot(B, B_EDITED));
    await index.settled();
    changes.length = 0;
    index.closed(closeNotice(B));
    await index.settled();
    expect(changes.map((c) => [c.changed, c.dependents])).toEqual([[B, [A]]]);
  });

  it('lists several importers sorted, and never the changed file', async () => {
    const { index, changes } = await workspace();
    index.submit(snapshot(A2, javaFile({ pkg: 'a', imports: ['p.Q'] })));
    index.submit(snapshot(B, B_TEXT));
    await index.settled();
    changes.length = 0;
    index.submit(snapshot(B, B_EDITED));
    await index.settled();
    expect(changes.map((c) => c.dependents)).toEqual([[A, A2]]);
  });
});

describe('not reported', () => {
  it('stays silent for an unchanged save or activation', async () => {
    const { index, changes } = await workspace();
    index.submit(snapshot(B, B_TEXT));
    await index.settled();
    changes.length = 0;
    index.submit(snapshot(B, B_TEXT, { trigger: 'save' }));
    index.submit(snapshot(B, B_TEXT, { trigger: 'activate' }));
    await index.settled();
    expect(changes).toEqual([]);
  });

  it('stays silent for a file no open file imports', async () => {
    const { index, disk, changes } = await workspace({
      [B]: B_TEXT,
      [OTHER]: javaFile({ pkg: 'x', types: ['Y'] }),
    });
    disk.files.set(
      OTHER,
      javaFile({ pkg: 'x', types: ['Y'], body: ' int n; ' }),
    );
    index.fileChanged(OTHER);
    await index.settled();
    expect(changes).toEqual([]);
  });

  it('leaves out a file still opening when an unrelated close re-resolves first (F5)', async () => {
    const opening = fileUri('n/N.java');
    const { index, changes } = await workspace({
      [B]: B_TEXT,
      [OTHER]: javaFile({ pkg: 'x', imports: ['p.Q'], types: ['Y'] }),
      [opening]: javaFile({ pkg: 'n', types: ['N'] }),
    });
    index.submit(
      snapshot(OTHER, javaFile({ pkg: 'x', imports: ['p.Q'], types: ['Y'] })),
    );
    await index.settled();
    changes.length = 0;
    // As switching tabs does: the close's disk work is queued before the new file's snapshot.
    index.closed(closeNotice(OTHER));
    index.submit(snapshot(opening, javaFile({ pkg: 'n', types: ['N'] })));
    await index.settled();
    expect(changes).toEqual([]);
  });

  it('leaves A out of its own update, even when its resolutions change', async () => {
    const { index, changes } = await workspace();
    index.submit(snapshot(A, javaFile({ pkg: 'a', types: ['A'] })));
    await index.settled();
    expect(changes).toEqual([]);
  });

  it('stays silent before the first scan ends, and at its end (clarification Q5)', async () => {
    const disk = memoryDisk({ [B]: B_TEXT });
    const { index } = makeIndex(disk);
    const changes: DependencyChange[] = [];
    index.onDependencyChange((change) => changes.push(change));
    index.submit(snapshot(A, A_TEXT));
    index.submit(snapshot(B, B_TEXT));
    await index.settled();
    index.submit(snapshot(B, B_EDITED));
    await index.settled();
    expect(index.firstScanEnded()).toBe(false);
    index.folderScanned(ROOT, [B], false);
    await index.settled();
    expect(index.firstScanEnded()).toBe(true);
    expect(changes).toEqual([]);
    index.submit(snapshot(B, B_TEXT));
    await index.settled();
    expect(changes.map((c) => c.dependents)).toEqual([[A]]);
  });
});

describe('listeners', () => {
  it('logs a throwing listener and still calls the next', async () => {
    const { index, lines, changes } = await workspace();
    index.onDependencyChange(() => {
      throw new Error('listener bug');
    });
    const later: DependencyChange[] = [];
    index.onDependencyChange((change) => later.push(change));
    index.submit(snapshot(B, B_EDITED));
    await index.settled();
    expect(changes).toHaveLength(1);
    expect(later).toHaveLength(1);
    expect(
      lines.some((l) => l.endsWith('index dependency listener threw')),
    ).toBe(true);
  });

  it('stops delivering after unsubscribe and after disposal', async () => {
    const { index, changes, stop } = await workspace();
    stop();
    index.submit(snapshot(B, B_EDITED));
    await index.settled();
    expect(changes).toEqual([]);
    const after: DependencyChange[] = [];
    index.onDependencyChange((change) => after.push(change));
    index.dispose();
    index.submit(snapshot(B, B_TEXT));
    await index.settled();
    expect(after).toEqual([]);
  });
});
