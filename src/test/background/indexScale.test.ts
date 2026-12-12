import { performance } from 'perf_hooks';

import { initParser } from '@/test/context/parserSetup';
import {
  fileUri,
  javaFile,
  makeIndex,
  memoryDisk,
  outcomes,
  snapshot,
  ROOT,
} from '@/test/background/memoryWorkspace';

/**
 * Card 19, SC-007: an initial scan of 1,000 Java files through the real parser. It asserts
 * counts only and prints the time, which is recorded once in ARCHITECTURE.md; a timing assertion
 * would not be deterministic (constitution IV).
 */

beforeAll(() => {
  initParser();
});

const PACKAGES = 10;
const PER_PACKAGE = 100;

function typeName(p: number, t: number): string {
  return `T${p}x${t}`;
}

it('indexes 1,000 files and resolves across them', async () => {
  const files: Record<string, string> = {};
  for (let p = 0; p < PACKAGES; p++) {
    for (let t = 0; t < PER_PACKAGE; t++) {
      const next = (p + 1) % PACKAGES;
      files[fileUri(`pkg${p}/${typeName(p, t)}.java`)] = javaFile({
        pkg: `pkg${p}`,
        imports: [
          `pkg${next}.${typeName(next, t)}`,
          `pkg${next}.${typeName(next, (t + 1) % PER_PACKAGE)}`,
          'java.util.List',
        ],
        types: [typeName(p, t)],
        body: '\n  private int value;\n  int get() { return value; }\n',
      });
    }
  }
  const { index } = makeIndex(memoryDisk(files));
  const started = performance.now();
  index.folderScanned(ROOT, Object.keys(files), false);
  await index.settled();
  const elapsed = performance.now() - started;

  expect(index.status()).toMatchObject({
    complete: true,
    indexed: PACKAGES * PER_PACKAGE,
  });
  const sample = fileUri('a/Sample.java');
  index.submit(
    snapshot(
      sample,
      javaFile({ pkg: 'a', imports: ['pkg3.T3x7', 'pkg9.T9x99'] }),
    ),
  );
  await index.settled();
  expect(outcomes(index, sample).map(([, outcome]) => outcome)).toEqual([
    'resolved',
    'resolved',
  ]);
  expect(index.importersOf(fileUri('pkg3/T3x7.java')).importers).toEqual([
    sample,
  ]);
  console.log(
    `index scale: ${PACKAGES * PER_PACKAGE} files scanned in ${Math.round(elapsed)} ms`,
  );
});
