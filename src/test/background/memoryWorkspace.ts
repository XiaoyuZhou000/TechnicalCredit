import { sha256Hex } from '@/background/cache/resultCache';
import type {
  FileClosedNotice,
  FileSnapshot,
  TriggerKind,
} from '@/background/events/fileEvents';
import type { DiskReader } from '@/background/imports/types';
import {
  WorkspaceIndex,
  type WorkspaceIndexOptions,
} from '@/background/imports/workspaceIndex';
import { extractOutline } from '@/context/javaParser';

/** Card 19: an in-memory workspace for the index's offline tests. No `vscode`, no Claude. */

export const ROOT = 'file:///w';
export const ROOT2 = 'file:///v';

export function fileUri(path: string, root = ROOT): string {
  return `${root}/${path}`;
}

/** Java text with a package (or none), imports and empty top-level classes. */
export function javaFile({
  pkg,
  imports = [],
  types = [],
  body = '',
}: {
  readonly pkg?: string;
  readonly imports?: readonly string[];
  readonly types?: readonly string[];
  readonly body?: string;
}): string {
  return [
    ...(pkg === undefined ? [] : [`package ${pkg};`, '']),
    ...imports.map((name) => `import ${name};`),
    ...(imports.length > 0 ? [''] : []),
    ...types.map((type) => `public class ${type} {${body}}`),
    '',
  ].join('\n');
}

export interface MemoryDisk extends DiskReader {
  readonly files: Map<string, string>;
  readonly reads: Map<string, number>;
  readonly stats: Map<string, number>;
  /** A size to report instead of the text's, e.g. to test the size bound. */
  readonly sizes: Map<string, number>;
  readonly unreadable: Set<string>;
  readCount(uri: string): number;
  totalReads(): number;
}

export function memoryDisk(files: Record<string, string> = {}): MemoryDisk {
  const disk: MemoryDisk = {
    files: new Map(Object.entries(files)),
    reads: new Map(),
    stats: new Map(),
    sizes: new Map(),
    unreadable: new Set(),
    stat(uri) {
      disk.stats.set(uri, (disk.stats.get(uri) ?? 0) + 1);
      const text = disk.files.get(uri);
      if (text === undefined) {
        return Promise.resolve(undefined);
      }
      return Promise.resolve(
        disk.sizes.get(uri) ?? Buffer.byteLength(text, 'utf8'),
      );
    },
    read(uri) {
      disk.reads.set(uri, (disk.reads.get(uri) ?? 0) + 1);
      if (disk.unreadable.has(uri)) {
        return Promise.resolve(undefined);
      }
      return Promise.resolve(disk.files.get(uri));
    },
    readCount: (uri) => disk.reads.get(uri) ?? 0,
    totalReads: () =>
      [...disk.reads.values()].reduce((sum, count) => sum + count, 0),
  };
  return disk;
}

let version = 0;

export function snapshot(
  uri: string,
  content: string,
  {
    root = ROOT,
    trigger = 'edit',
  }: { readonly root?: string; readonly trigger?: TriggerKind } = {},
): FileSnapshot {
  version++;
  return {
    workspaceId: root,
    fileUri: uri,
    languageId: 'java',
    version,
    content,
    trigger,
    observedAt: 0,
  };
}

export function closeNotice(uri: string, root = ROOT): FileClosedNotice {
  return { workspaceId: root, fileUri: uri, observedAt: 0 };
}

export interface TestIndex {
  readonly index: WorkspaceIndex;
  readonly disk: MemoryDisk;
  readonly lines: string[];
  /** Scans every disk file under each root, as the watcher's initial scan does, and settles. */
  scanAll(): Promise<void>;
}

export function makeIndex(
  disk: MemoryDisk,
  options: Partial<WorkspaceIndexOptions> = {},
): TestIndex {
  const lines: string[] = [];
  const index = new WorkspaceIndex({
    reader: disk,
    outline: extractOutline,
    hash: sha256Hex,
    now: () => 0,
    log: (line) => lines.push(line),
    ...options,
  });
  return {
    index,
    disk,
    lines,
    scanAll: async () => {
      const roots = [ROOT, ROOT2];
      for (const root of roots) {
        const uris = [...disk.files.keys()].filter((uri) =>
          uri.startsWith(`${root}/`),
        );
        if (uris.length > 0 || root === ROOT) {
          index.folderScanned(root, uris, false);
        }
      }
      await index.settled();
    },
  };
}

/** The resolutions of an open file, as `[name, outcome, target]` triples. */
export function outcomes(
  index: WorkspaceIndex,
  uri: string,
): [string, string, string | null][] {
  return (index.resolutionOf(uri)?.resolutions ?? []).map((r) => [
    r.name,
    r.outcome,
    r.target,
  ]);
}
