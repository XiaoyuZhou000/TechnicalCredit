import { sha256Hex } from '@/background/cache/resultCache';
import { DocumentHashes } from '@/comment/documentHashes';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/** Card 17 (PR #22 review): the hint layer's hash memo must not outlive a document. */

const URI = 'file:///w/A.java';

describe('DocumentHashes', () => {
  it('hashes a document version once', () => {
    const hashes = new DocumentHashes(sha256Hex);
    const text = jest.fn(() => 'class A {}');
    expect(hashes.hashOf(URI, 1, text)).toBe(sha256Hex('class A {}'));
    expect(hashes.hashOf(URI, 1, text)).toBe(sha256Hex('class A {}'));
    expect(text).toHaveBeenCalledTimes(1);
  });

  it('hashes the new content after close, modify on disk and reopen with the same version', () => {
    const hashes = new DocumentHashes(sha256Hex);
    hashes.hashOf(URI, 1, () => 'class A {}');

    // VS Code closes the document; the file changes on disk; reopening starts at version 1 again.
    hashes.forget(URI);
    expect(hashes.hashOf(URI, 1, () => 'class A { int x; }')).toBe(
      sha256Hex('class A { int x; }'),
    );
  });

  it('would have returned the old hash without the close (the bug the review found)', () => {
    const hashes = new DocumentHashes(sha256Hex);
    hashes.hashOf(URI, 1, () => 'class A {}');
    expect(hashes.hashOf(URI, 1, () => 'class A { int x; }')).toBe(
      sha256Hex('class A {}'),
    );
  });

  it('forgets only the closed document', () => {
    const hashes = new DocumentHashes(sha256Hex);
    const other = 'file:///w/B.java';
    hashes.hashOf(URI, 1, () => 'a');
    hashes.hashOf(other, 1, () => 'b');
    hashes.forget(URI);
    const text = jest.fn(() => 'changed');
    expect(hashes.hashOf(other, 1, text)).toBe(sha256Hex('b'));
    expect(text).not.toHaveBeenCalled();
  });
});
