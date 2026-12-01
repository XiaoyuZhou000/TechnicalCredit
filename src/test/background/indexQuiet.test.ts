import * as fs from 'fs';
import * as path from 'path';

import { fanOutSink } from '@/background/events/fanOutSink';
import type {
  FileClosedNotice,
  FileSnapshot,
  SnapshotSink,
} from '@/background/events/fileEvents';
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

/** Card 19, US6: the index is invisible and free (constitution XI). */

beforeAll(() => {
  initParser();
});

afterEach(() => {
  jest.useRealTimers();
});

const A = fileUri('a/A.java');
const Q = fileUri('p/Q.java');

const CORE_FILES = [
  'src/background/imports/types.ts',
  'src/background/imports/skipRules.ts',
  'src/background/imports/resolveImports.ts',
  'src/background/imports/workspaceIndex.ts',
  'src/background/events/fanOutSink.ts',
  'src/context/javaParser/outline.ts',
];

function importsOf(file: string): string[] {
  const text = fs.readFileSync(path.join(__dirname, '../../..', file), 'utf8');
  return [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1] ?? '');
}

describe('US6 discovery only', () => {
  it('returns from scans and snapshots before doing any work', () => {
    const { index } = makeIndex(
      memoryDisk({ [Q]: javaFile({ pkg: 'p', types: ['Q'] }) }),
    );
    index.folderScanned(ROOT, [Q], false);
    index.submit(snapshot(A, javaFile({ pkg: 'a', imports: ['p.Q'] })));
    expect(index.status().parses).toBe(0);
    expect(index.status().complete).toBe(false);
  });

  it('can reach no detector, cache, scheduler, live gate or Claude client', () => {
    for (const file of CORE_FILES) {
      for (const specifier of importsOf(file)) {
        expect(specifier).not.toMatch(
          /vscode|utils\/claude|anthropic-ai|background\/(detector|cache|scheduler|live|suggestions|status)\//,
        );
      }
    }
  });

  it('leaves the scheduler receiving exactly its own events, and calls nothing else', async () => {
    const received: string[] = [];
    const scheduler: SnapshotSink = {
      submit: (s: FileSnapshot) => received.push(`submit ${s.fileUri}`),
      closed: (n: FileClosedNotice) => received.push(`closed ${n.fileUri}`),
    };
    const detector = jest.fn();
    const cache = { lookup: jest.fn(), store: jest.fn() };
    const { index, disk } = makeIndex(
      memoryDisk({ [Q]: javaFile({ pkg: 'p', types: ['Q'] }) }),
    );
    const sink = fanOutSink([scheduler, index], () => undefined);
    index.folderScanned(ROOT, [Q], false);
    sink.submit(snapshot(A, javaFile({ pkg: 'a', imports: ['p.Q'] })));
    sink.submit(snapshot(Q, javaFile({ pkg: 'p', types: ['R'] })));
    disk.files.set(A, javaFile({ pkg: 'a' }));
    sink.closed(closeNotice(A));
    index.fileCreated(ROOT, fileUri('n/N.java'));
    index.removed(fileUri('n'));
    await index.settled();
    expect(received).toEqual([`submit ${A}`, `submit ${Q}`, `closed ${A}`]);
    expect(detector).not.toHaveBeenCalled();
    expect(cache.lookup).not.toHaveBeenCalled();
    expect(cache.store).not.toHaveBeenCalled();
  });

  it('stops reading files when disposed mid-scan', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i++) {
      files[fileUri(`p/T${i}.java`)] = javaFile({ pkg: 'p', types: [`T${i}`] });
    }
    const disk = memoryDisk(files);
    const { index } = makeIndex(disk);
    index.folderScanned(ROOT, Object.keys(files), false);
    await Promise.resolve();
    await Promise.resolve();
    index.dispose();
    await index.settled();
    const reads = disk.totalReads();
    expect(reads).toBeLessThan(40);
    index.folderScanned(ROOT, Object.keys(files), false);
    await index.settled();
    expect(disk.totalReads()).toBe(reads);
    expect(index.status().complete).toBe(false);
  });

  it('holds no timer, busy or idle', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const { index } = makeIndex(
      memoryDisk({ [Q]: javaFile({ pkg: 'p', types: ['Q'] }) }),
    );
    index.folderScanned(ROOT, [Q], false);
    index.submit(snapshot(A, javaFile({ pkg: 'a', imports: ['p.Q'] })));
    expect(jest.getTimerCount()).toBe(0);
    await index.settled();
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('US6 logs', () => {
  it('writes nothing during the scan, then the ready line and one line per open file, then one per changed summary, metadata only (SC-008)', async () => {
    const qText = javaFile({ pkg: 'p', types: ['Q'] });
    const aText = javaFile({
      pkg: 'a',
      imports: ['p.Q', 'java.util.List', 'p.*'],
      types: ['Secret'],
    });
    const { index, lines } = makeIndex(memoryDisk({ [Q]: qText }));
    // A is open before the scan, so its answer changes while the scan runs; none of that is logged.
    index.submit(snapshot(A, aText));
    index.folderScanned(ROOT, [Q], false);
    await index.settled();
    expect(lines).toEqual([
      '1970-01-01T00:00:00.000Z index ready: 2 files, skipped excluded=0 too-large=0 file-limit=0 unreadable=0, 1 open',
      `1970-01-01T00:00:00.000Z index ${A}: 1 resolved, wildcard=1, external=1`,
    ]);

    index.submit(snapshot(A, aText, { trigger: 'save' }));
    await index.settled();
    expect(lines).toHaveLength(2); // an unchanged summary writes nothing

    const edited = javaFile({ pkg: 'a', imports: ['p.Q'], types: ['Secret'] });
    index.submit(snapshot(A, edited));
    await index.settled();
    expect(lines.slice(2)).toEqual([
      `1970-01-01T00:00:00.000Z index ${A}: 1 resolved`,
    ]);

    const forbidden = [
      'p.Q',
      'java.util',
      'Secret',
      ...[qText, aText, edited].flatMap((t) =>
        t.split('\n').filter((l) => l.trim().length > 3),
      ),
    ];
    for (const line of lines) {
      for (const text of forbidden) {
        expect(line).not.toContain(text);
      }
    }
  });
});
