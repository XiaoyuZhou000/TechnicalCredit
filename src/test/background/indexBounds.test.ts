import {
  isInSkippedFolder,
  isUnder,
  MAX_INDEXED_FILE_BYTES,
  MAX_INDEXED_FILES,
  SKIPPED_FOLDERS,
} from '@/background/imports/skipRules';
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

/** Card 19: the index's bounds (FR-019–FR-021, clarifications Q1 and Q2). */

beforeAll(() => {
  initParser();
});

describe('skip rules', () => {
  it('pins the agreed bounds', () => {
    expect(SKIPPED_FOLDERS).toEqual([
      '.git',
      'node_modules',
      'target',
      'build',
      'out',
      'bin',
      '.gradle',
      '.idea',
      '.vscode',
    ]);
    expect(MAX_INDEXED_FILE_BYTES).toBe(512 * 1024);
    expect(MAX_INDEXED_FILES).toBe(20_000);
  });

  it('skips a folder at any depth, by exact segment', () => {
    expect(isInSkippedFolder(ROOT, `${ROOT}/target/gen/A.java`)).toBe(true);
    expect(isInSkippedFolder(ROOT, `${ROOT}/m/n/node_modules/x/A.java`)).toBe(
      true,
    );
    expect(isInSkippedFolder(ROOT, `${ROOT}/buildings/A.java`)).toBe(false);
    expect(isInSkippedFolder(ROOT, `${ROOT}/src/build.java`)).toBe(false);
    expect(isInSkippedFolder(ROOT, `${ROOT}/src/A.java`)).toBe(false);
  });

  it('matches a prefix only at a path boundary', () => {
    expect(isUnder(`${ROOT}/a`, `${ROOT}/a`)).toBe(true);
    expect(isUnder(`${ROOT}/a`, `${ROOT}/a/B.java`)).toBe(true);
    expect(isUnder(`${ROOT}/a`, `${ROOT}/ab/B.java`)).toBe(false);
  });
});

describe('US6 bounds', () => {
  it('skips excluded, too-large and unreadable files, counts them, and completes', async () => {
    const excluded = [
      fileUri('node_modules/lib/X.java'),
      fileUri('target/generated/Y.java'),
    ];
    const big = fileUri('p/Big.java');
    const broken = fileUri('p/Broken.java');
    const fine = fileUri('p/Q.java');
    const disk = memoryDisk({
      [excluded[0] ?? '']: javaFile({ pkg: 'lib', types: ['X'] }),
      [excluded[1] ?? '']: javaFile({ pkg: 'gen', types: ['Y'] }),
      [big]: javaFile({ pkg: 'p', types: ['Big'] }),
      [broken]: javaFile({ pkg: 'p', types: ['Broken'] }),
      [fine]: javaFile({ pkg: 'p', types: ['Q'] }),
      [fileUri('buildings/Z.java')]: javaFile({ pkg: 'z', types: ['Z'] }),
    });
    disk.sizes.set(big, 600 * 1024);
    disk.unreadable.add(broken);
    const { index, scanAll } = makeIndex(disk);
    await scanAll();
    for (const uri of [...excluded, big]) {
      expect(disk.readCount(uri)).toBe(0);
    }
    expect(index.status()).toMatchObject({
      complete: true,
      indexed: 2,
      skipped: { excluded: 2, tooLarge: 1, fileLimit: 0, unreadable: 1 },
    });
  });

  it('counts an open document over 512 KB of UTF-8 as too large', async () => {
    const { index, scanAll } = makeIndex(memoryDisk());
    await scanAll();
    const huge = `package a;\nclass A {\n// ${'é'.repeat(300 * 1024)}\n}\n`;
    index.submit(snapshot(fileUri('a/A.java'), huge));
    await index.settled();
    expect(index.status().skipped.tooLarge).toBe(1);
    expect(index.status().parses).toBe(0);
  });

  it('indexes an open document in a skipped folder while it is open, and drops it on close', async () => {
    const generated = fileUri('target/gen/G.java');
    const A = fileUri('a/A.java');
    const { index, scanAll } = makeIndex(memoryDisk());
    await scanAll();
    index.submit(snapshot(generated, javaFile({ pkg: 'g', types: ['G'] })));
    index.submit(snapshot(A, javaFile({ pkg: 'a', imports: ['g.G'] })));
    await index.settled();
    expect(outcomes(index, A)).toEqual([['g.G', 'resolved', generated]]);
    index.closed(closeNotice(generated));
    await index.settled();
    expect(outcomes(index, A)).toEqual([['g.G', 'external', null]]);
  });

  it('stops discovery at the file-count bound and reports itself incomplete', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 5; i++) {
      files[fileUri(`p/T${i}.java`)] = javaFile({ pkg: 'p', types: [`T${i}`] });
    }
    const { index, scanAll } = makeIndex(memoryDisk(files), { maxFiles: 3 });
    await scanAll();
    expect(index.status()).toMatchObject({
      complete: false,
      indexed: 3,
      skipped: { fileLimit: 2 },
    });
  });

  it('reports a truncated scan as incomplete', async () => {
    const { index } = makeIndex(memoryDisk());
    index.folderScanned(ROOT, [], true);
    await index.settled();
    expect(index.status().complete).toBe(false);
  });

  it('releases a removed folder’s share of the file-count bound (PR #26 review)', async () => {
    const big = fileUri('p/Big.java');
    const fresh = fileUri('q/New.java', ROOT2);
    const disk = memoryDisk({
      [big]: javaFile({ pkg: 'p', types: ['Big'] }),
      [fresh]: javaFile({ pkg: 'q', types: ['New'] }),
    });
    disk.sizes.set(big, 600 * 1024);
    const { index } = makeIndex(disk, { maxFiles: 1 });
    index.folderScanned(ROOT, [big], false);
    await index.settled();
    expect(index.status().skipped.tooLarge).toBe(1);
    index.folderRemoved(ROOT);
    index.fileCreated(ROOT2, fresh);
    await index.settled();
    expect(index.entryOf(fresh)).toBeDefined();
    expect(index.status()).toMatchObject({
      complete: true,
      skipped: { tooLarge: 0, fileLimit: 0 },
    });
  });

  it('stops counting a removed folder’s file-limit skips as incompleteness', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 3; i++) {
      files[fileUri(`p/T${i}.java`)] = javaFile({ pkg: 'p', types: [`T${i}`] });
    }
    const { index } = makeIndex(memoryDisk(files), { maxFiles: 2 });
    index.folderScanned(ROOT, Object.keys(files), false);
    await index.settled();
    expect(index.status()).toMatchObject({
      complete: false,
      skipped: { fileLimit: 1 },
    });
    index.folderRemoved(ROOT);
    await index.settled();
    expect(index.status()).toMatchObject({
      complete: true,
      indexed: 0,
      skipped: { fileLimit: 0 },
    });
  });

  it('keeps a nested folder’s skip records and bound share when its parent is removed', async () => {
    const SUB = `${ROOT}/sub`;
    const big = `${SUB}/p/Big.java`;
    const disk = memoryDisk({ [big]: javaFile({ pkg: 'p', types: ['Big'] }) });
    disk.sizes.set(big, 600 * 1024);
    const { index } = makeIndex(disk, { maxFiles: 1 });
    index.folderScanned(SUB, [big], false);
    await index.settled();
    index.folderRemoved(ROOT);
    index.fileCreated(ROOT2, fileUri('q/New.java', ROOT2));
    await index.settled();
    expect(index.status().skipped).toMatchObject({ tooLarge: 1, fileLimit: 1 });
  });

  it('clears the skip record of a deleted file that only the bound kept out (PR #26 review)', async () => {
    const B = fileUri('p/B.java');
    const C = fileUri('p/C.java');
    const disk = memoryDisk({
      [B]: javaFile({ pkg: 'p', types: ['B'] }),
      [C]: javaFile({ pkg: 'p', types: ['C'] }),
    });
    const { index } = makeIndex(disk, { maxFiles: 1 });
    index.folderScanned(ROOT, [B], false);
    await index.settled();
    index.fileCreated(ROOT, C);
    await index.settled();
    expect(index.status()).toMatchObject({
      complete: false,
      skipped: { fileLimit: 1 },
    });
    disk.files.delete(C);
    index.removed(C);
    await index.settled();
    expect(index.status()).toMatchObject({
      complete: true,
      skipped: { fileLimit: 0 },
    });
    index.removed(fileUri('p'));
    await index.settled();
    expect(index.status()).toMatchObject({
      indexed: 0,
      skipped: { fileLimit: 0 },
    });
  });
});
