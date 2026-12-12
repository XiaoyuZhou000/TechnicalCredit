import * as vscode from 'vscode';

import { isUnder, MAX_INDEXED_FILES } from '@/background/imports/skipRules';
import type { DiskReader } from '@/background/imports/types';
import type { WorkspaceIndex } from '@/background/imports/workspaceIndex';

/** Card 19: reads files that aren't open through VS Code's file system. Never throws. */
export function createDiskReader(): DiskReader {
  return {
    stat: async (uri) => {
      try {
        return (await vscode.workspace.fs.stat(vscode.Uri.parse(uri))).size;
      } catch {
        return undefined;
      }
    },
    read: async (uri) => {
      try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.parse(uri));
        return Buffer.from(bytes).toString('utf8');
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Card 20 (research R4): a file's text as the index reads it: an open document's latest text,
 * unsaved edits included, otherwise the disk's. Never throws.
 */
export function createTextReader(): (
  uri: string,
) => Promise<string | undefined> {
  const disk = createDiskReader();
  return async (uri) => {
    const open = vscode.workspace.textDocuments.find(
      (document) => document.uri.toString() === uri,
    );
    if (open !== undefined) {
      return open.getText();
    }
    return disk.read(uri);
  };
}

function isJava(uri: vscode.Uri): boolean {
  return uri.scheme === 'file' && uri.path.endsWith('.java');
}

/** `undefined` as the exclude makes VS Code apply `files.exclude` (clarification Q1). */
function javaFilesUnder(
  folder: vscode.WorkspaceFolder,
  pattern: string,
  max: number,
): Thenable<vscode.Uri[]> {
  return vscode.workspace.findFiles(
    new vscode.RelativePattern(folder, pattern),
    undefined,
    max,
  );
}

/**
 * Card 19's only VS Code adapter: the initial scan, file-system changes and workspace-folder
 * changes, turned into the index's plain calls. Document events reach the index through the
 * file-event monitor instead. The skip list, bounds and every decision stay in the index.
 */
export function startWorkspaceWatcher(
  index: WorkspaceIndex,
  onError: (error: unknown) => void,
): vscode.Disposable {
  let stopped = false;

  const scan = async (
    folders: readonly vscode.WorkspaceFolder[],
  ): Promise<void> => {
    // Every folder is listed before any is reported, so the index can't call itself complete
    // while another folder's list is still on its way.
    const listed = await Promise.all(
      folders.map(async (folder) => ({
        folder,
        uris: await javaFilesUnder(folder, '**/*.java', MAX_INDEXED_FILES + 1),
      })),
    );
    if (stopped) {
      return;
    }
    for (const { folder, uris } of listed) {
      index.folderScanned(
        folder.uri.toString(),
        uris.filter(isJava).map((uri) => uri.toString()),
        uris.length > MAX_INDEXED_FILES,
      );
    }
  };

  /**
   * A created Java file, or a folder moved in (reported as one event). It is checked against every
   * workspace folder that contains it, not just the innermost one, so each folder's own
   * `files.exclude` decides whether that folder reports it; the index hands a file over only to a
   * folder that did (PR #26 review).
   */
  const created = async (uri: vscode.Uri): Promise<void> => {
    if (uri.scheme !== 'file') {
      return;
    }
    const containing = (vscode.workspace.workspaceFolders ?? []).filter(
      (folder) =>
        // Compared as strings, as the index stores them; `toString` normalises the drive letter.
        folder.uri.scheme === 'file' &&
        isUnder(folder.uri.toString(), uri.toString()) &&
        folder.uri.toString() !== uri.toString(),
    );
    if (containing.length === 0) {
      return;
    }
    const directory =
      !isJava(uri) &&
      ((await vscode.workspace.fs.stat(uri)).type &
        vscode.FileType.Directory) !==
        0;
    if (!isJava(uri) && !directory) {
      return;
    }
    for (const folder of containing) {
      const relative = uri.path.slice(
        folder.uri.path.replace(/\/$/, '').length + 1,
      );
      const found = directory
        ? await javaFilesUnder(
            folder,
            `${relative}/**/*.java`,
            MAX_INDEXED_FILES + 1,
          )
        : await javaFilesUnder(folder, relative, 1);
      if (stopped) {
        return;
      }
      for (const file of found.filter(isJava)) {
        index.fileCreated(folder.uri.toString(), file.toString());
      }
    }
  };

  const report = (work: Promise<void>): void => {
    work.catch(onError);
  };

  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  const listeners = [
    watcher,
    watcher.onDidCreate((uri) => report(created(uri))),
    watcher.onDidChange((uri) => {
      if (isJava(uri)) {
        index.fileChanged(uri.toString());
      }
    }),
    // A deleted folder arrives as one event for the folder, so every delete removes by prefix.
    watcher.onDidDelete((uri) => index.removed(uri.toString())),
    vscode.workspace.onDidChangeWorkspaceFolders((event) => {
      for (const folder of event.removed) {
        index.folderRemoved(folder.uri.toString());
      }
      // A re-added folder is accepted again before its scan starts; a scan of the removed one
      // that finishes late is still ignored until this point.
      for (const folder of event.added) {
        index.folderAdded(folder.uri.toString());
      }
      report(scan(event.added));
    }),
  ];

  const folders = vscode.workspace.workspaceFolders ?? [];
  // Card 21: with nothing to scan, the first scan has ended, so nothing waits for it.
  if (folders.length === 0) {
    index.noFolders();
  }
  report(scan(folders));

  return vscode.Disposable.from(...listeners, {
    dispose: () => {
      stopped = true;
    },
  });
}
