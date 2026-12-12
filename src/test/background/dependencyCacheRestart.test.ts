import { DEFAULT_QUIET_MS } from '@/background/scheduler/scheduler';
import type { AnalysisScope } from '@/context/dependencyContext/types';
import { flush, startE2E } from '@/test/background/endToEndHarness';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';
import {
  fileUri,
  makeIndex,
  memoryDisk,
  snapshot,
  ROOT,
} from '@/test/background/memoryWorkspace';
import { initParser } from '@/test/context/parserSetup';
import {
  FIXTURE_PATHS,
  SERVICE,
  fixtureText,
  oneHopWorkspace,
} from '@/test/context/oneHopWorkspace';
import { answer, candidate } from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 21 US2.3 (clarification Q1, FR-023, constitution XI): after a restart, under one-hop
 * scope, a cache miss before the index's first scan ends waits for it, then is decided again
 * and hits the result stored before the restart. Real assembly, shared memory cache store.
 */

beforeAll(() => {
  initParser();
});

const SCRIPT = { abstraction: answer(candidate('abstraction')) };
const SERVICE_PATH = 'app/OrderService.java';

/** An index over the fixtures that hasn't scanned yet: as just after a restart. */
function unscannedIndex() {
  const files: Record<string, string> = {};
  for (const relative of FIXTURE_PATHS) {
    files[fileUri(relative)] = fixtureText(relative);
  }
  const disk = memoryDisk(files);
  const { index } = makeIndex(disk);
  // The live event for the open file arrives before the scan, as it does at startup.
  index.submit(snapshot(SERVICE, files[SERVICE] ?? ''));
  return {
    index,
    readText: (uri: string) => Promise.resolve(disk.files.get(uri)),
    endScan: async () => {
      index.folderScanned(ROOT, [...disk.files.keys()], false);
      await index.settled();
    },
  };
}

/** Run one: analyse `OrderService.java` with context and store it in `cacheStore`. */
async function firstRun(cacheStore: ReturnType<typeof createMemoryCacheStore>) {
  const ws = await oneHopWorkspace();
  const e2e = startE2E({
    script: SCRIPT,
    cacheStore,
    context: {
      index: ws.index,
      readText: ws.readText,
      scope: () => 'oneHopImports',
    },
  });
  e2e.open(SERVICE_PATH, ws.files.get(SERVICE));
  await e2e.tick(DEFAULT_QUIET_MS);
  await flush(50);
  expect(e2e.logs.some((l) => /cache stored .* deps=2 fp /.test(l))).toBe(true);
  e2e.shutdown();
}

describe('a restart while the index scans (US2.3)', () => {
  it('waits for the first scan on a one-hop miss, then hits the stored result with no call', async () => {
    const cacheStore = createMemoryCacheStore();
    await firstRun(cacheStore);

    const restart = unscannedIndex();
    await restart.index.settled();
    const e2e = startE2E({
      script: SCRIPT,
      cacheStore,
      context: {
        index: restart.index,
        readText: restart.readText,
        scope: () => 'oneHopImports',
      },
    });
    e2e.open(SERVICE_PATH, fixtureText(SERVICE_PATH));
    await e2e.tick(DEFAULT_QUIET_MS);
    await flush(50);
    expect(e2e.logs.some((l) => l.includes('waiting for index'))).toBe(true);
    expect(e2e.claude.calls).toHaveLength(0);

    await restart.endScan();
    await flush(50);
    expect(
      e2e.logs.some((l) => /cache hit \d+ findings .* deps=2 fp /.test(l)),
    ).toBe(true);
    expect(e2e.claude.calls).toHaveLength(0);
    e2e.shutdown();
  });

  it('never waits under current-file scope', async () => {
    const restart = unscannedIndex();
    await restart.index.settled();
    const e2e = startE2E({
      script: SCRIPT,
      context: {
        index: restart.index,
        readText: restart.readText,
        scope: () => 'currentFile',
      },
    });
    e2e.open(SERVICE_PATH, fixtureText(SERVICE_PATH));
    await e2e.tick(DEFAULT_QUIET_MS);
    await flush(50);
    expect(e2e.logs.some((l) => l.includes('waiting for index'))).toBe(false);
    expect(e2e.claude.calls.length).toBeGreaterThan(0);
    e2e.shutdown();
  });

  it('never waits in a workspace with no folders', async () => {
    const restart = unscannedIndex();
    restart.index.noFolders();
    const e2e = startE2E({
      script: SCRIPT,
      context: {
        index: restart.index,
        readText: restart.readText,
        scope: () => 'oneHopImports',
      },
    });
    e2e.open(SERVICE_PATH, fixtureText(SERVICE_PATH));
    await e2e.tick(DEFAULT_QUIET_MS);
    await flush(50);
    expect(e2e.logs.some((l) => l.includes('waiting for index'))).toBe(false);
    expect(e2e.claude.calls.length).toBeGreaterThan(0);
    e2e.shutdown();
  });

  it('lets waiting work go at once when one-hop scope is switched off', async () => {
    const restart = unscannedIndex();
    await restart.index.settled();
    let scope: AnalysisScope = 'oneHopImports';
    const e2e = startE2E({
      script: SCRIPT,
      context: {
        index: restart.index,
        readText: restart.readText,
        scope: () => scope,
      },
    });
    e2e.open(SERVICE_PATH, fixtureText(SERVICE_PATH));
    await e2e.tick(DEFAULT_QUIET_MS);
    await flush(50);
    expect(e2e.claude.calls).toHaveLength(0);
    scope = 'currentFile';
    e2e.assembly.contextChanged();
    await flush(50);
    expect(e2e.claude.calls.length).toBeGreaterThan(0);
    e2e.shutdown();
  });

  it('drops waiting work when the file is closed', async () => {
    const restart = unscannedIndex();
    await restart.index.settled();
    const e2e = startE2E({
      script: SCRIPT,
      context: {
        index: restart.index,
        readText: restart.readText,
        scope: () => 'oneHopImports',
      },
    });
    const doc = e2e.open(SERVICE_PATH, fixtureText(SERVICE_PATH));
    await e2e.tick(DEFAULT_QUIET_MS);
    await flush(50);
    e2e.close(doc);
    await restart.endScan();
    await flush(50);
    expect(e2e.claude.calls).toHaveLength(0);
    e2e.shutdown();
  });
});
