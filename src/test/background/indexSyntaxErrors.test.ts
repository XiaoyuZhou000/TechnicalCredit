import { initParser } from '@/test/context/parserSetup';
import {
  fileUri,
  javaFile,
  makeIndex,
  memoryDisk,
  outcomes,
  snapshot,
} from '@/test/background/memoryWorkspace';
import { sha256Hex } from '@/background/cache/resultCache';

/** Card 19, US5: a broken snapshot adds what it can see and removes nothing (research R7). */

beforeAll(() => {
  initParser();
});

const A = fileUri('a/A.java');
const Q = fileUri('p/Q.java');
const R = fileUri('p/R.java');

async function scanned() {
  const made = makeIndex(
    memoryDisk({
      [Q]: javaFile({ pkg: 'p', types: ['Q'] }),
      [R]: javaFile({ pkg: 'p', types: ['R'] }),
    }),
  );
  await made.scanAll();
  return made;
}

/** `import p.Q` loses its semicolon and a method body is unfinished. */
const BROKEN_Q = [
  'package a;',
  '',
  'import p.Q',
  '',
  'public class A {',
  '  void m() { int x = ; }',
  '}',
  '',
].join('\n');

describe('US5 syntax errors', () => {
  it('keeps an import that a broken snapshot no longer shows', async () => {
    const { index } = await scanned();
    index.submit(
      snapshot(A, javaFile({ pkg: 'a', imports: ['p.Q'], types: ['A'] })),
    );
    await index.settled();
    index.submit(snapshot(A, BROKEN_Q));
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'resolved', Q]]);
  });

  it('adds a complete import the broken snapshot shows, after what it can see', async () => {
    const { index } = await scanned();
    index.submit(
      snapshot(A, javaFile({ pkg: 'a', imports: ['p.Q'], types: ['A'] })),
    );
    await index.settled();
    const broken = [
      'package a;',
      'import p.R;',
      'public class A {',
      '  void m() { int x = ; }',
      '}',
    ].join('\n');
    index.submit(snapshot(A, broken));
    await index.settled();
    expect(outcomes(index, A)).toEqual([
      ['p.R', 'resolved', R],
      ['p.Q', 'resolved', Q],
    ]);
  });

  it('removes the import once a clean parse no longer has it', async () => {
    const { index } = await scanned();
    index.submit(
      snapshot(A, javaFile({ pkg: 'a', imports: ['p.Q'], types: ['A'] })),
    );
    await index.settled();
    index.submit(snapshot(A, BROKEN_Q));
    await index.settled();
    index.submit(
      snapshot(A, javaFile({ pkg: 'a', imports: ['p.R'], types: ['A'] })),
    );
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.R', 'resolved', R]]);
  });

  it('keeps a declaration that a broken B no longer shows', async () => {
    const { index } = await scanned();
    index.submit(
      snapshot(A, javaFile({ pkg: 'a', imports: ['p.Q'], types: ['A'] })),
    );
    index.submit(snapshot(Q, javaFile({ pkg: 'p', types: ['Q'] })));
    await index.settled();
    index.submit(snapshot(Q, 'package p;\n@ class Q {\n'));
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'resolved', Q]]);
  });

  it('keeps the package when the broken snapshot has no complete one, and hashes the latest text', async () => {
    const { index } = await scanned();
    index.submit(snapshot(Q, javaFile({ pkg: 'p', types: ['Q'] })));
    index.submit(
      snapshot(A, javaFile({ pkg: 'a', imports: ['p.Q'], types: ['A'] })),
    );
    await index.settled();
    const broken = 'package p\nclass Q {}\n';
    index.submit(snapshot(Q, broken));
    await index.settled();
    expect(outcomes(index, A)).toEqual([['p.Q', 'resolved', Q]]);
    expect(index.entryOf(Q)).toMatchObject({
      packageName: 'p',
      hasSyntaxErrors: true,
      contentHash: sha256Hex(broken),
      source: 'open',
    });
  });
});
