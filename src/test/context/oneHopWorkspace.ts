import * as fs from 'fs';
import * as path from 'path';

import { sha256Hex } from '@/background/cache/resultCache';
import type { WorkspaceIndex } from '@/background/imports/workspaceIndex';
import type { ImportSource } from '@/context/dependencyContext/select';
import {
  fileUri,
  makeIndex,
  memoryDisk,
  snapshot,
  ROOT,
} from '@/test/background/memoryWorkspace';

/**
 * Card 20: the one-hop fixtures in a real card 19 index over an in-memory disk, with
 * `OrderService.java` open. `readText` reads what the context builder would: an open file's
 * text, else the disk's, and counts every read per URI.
 */

const FIXTURES = path.join(__dirname, '../background/fixtures/onehop');

export const FIXTURE_PATHS = [
  'app/OrderService.java',
  'domain/Order.java',
  'domain/OrderRepository.java',
  'domain/Audit.java',
  'broken/Broken.java',
] as const;

export const SERVICE = fileUri('app/OrderService.java');
export const ORDER = fileUri('domain/Order.java');
export const REPOSITORY = fileUri('domain/OrderRepository.java');
export const AUDIT = fileUri('domain/Audit.java');
export const BROKEN = fileUri('broken/Broken.java');

export function fixtureText(relative: string): string {
  return fs.readFileSync(path.join(FIXTURES, relative), 'utf8');
}

export interface OneHopWorkspace {
  readonly index: WorkspaceIndex;
  readonly source: ImportSource;
  readonly files: Map<string, string>;
  readonly readText: (uri: string) => Promise<string | undefined>;
  readCount(uri: string): number;
  /** Unsaved text for an open file: what `readText` returns from now on. */
  setOpenText(uri: string, text: string): void;
  makeUnreadable(uri: string): void;
  /** Submits an open file's text to the index, as an edit would, and settles. */
  open(uri: string, text: string): Promise<void>;
  readonly hash: (text: string) => string;
}

export async function oneHopWorkspace(
  extra: Record<string, string> = {},
  /** Card 23: the index's clock, so its reports share a test's fake time; 0 when absent. */
  options: { readonly now?: () => number } = {},
): Promise<OneHopWorkspace> {
  const files: Record<string, string> = {};
  for (const relative of FIXTURE_PATHS) {
    files[fileUri(relative)] = fixtureText(relative);
  }
  Object.assign(files, extra);
  const disk = memoryDisk(files);
  const { index, scanAll } = makeIndex(
    disk,
    options.now === undefined ? {} : { now: options.now },
  );
  await scanAll();
  index.submit(snapshot(SERVICE, files[SERVICE] ?? ''));
  await index.settled();

  const openText = new Map<string, string>();
  const unreadable = new Set<string>();
  const reads = new Map<string, number>();
  return {
    index,
    source: index,
    files: disk.files,
    readText: (uri) => {
      reads.set(uri, (reads.get(uri) ?? 0) + 1);
      if (unreadable.has(uri)) {
        return Promise.resolve(undefined);
      }
      return Promise.resolve(openText.get(uri) ?? disk.files.get(uri));
    },
    readCount: (uri) => reads.get(uri) ?? 0,
    setOpenText: (uri, text) => {
      openText.set(uri, text);
    },
    makeUnreadable: (uri) => {
      unreadable.add(uri);
    },
    open: async (uri, text) => {
      openText.set(uri, text);
      index.submit(snapshot(uri, text, { root: ROOT }));
      await index.settled();
    },
    hash: sha256Hex,
  };
}
