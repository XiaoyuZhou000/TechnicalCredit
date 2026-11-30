/**
 * Card 17: the open documents' content hashes, computed once per document version. A closed
 * document's entry is forgotten (PR #22 review): a reopened document can reuse a version number
 * with different content. Only this local hash is forgotten; the result cache is untouched and
 * can still answer unchanged content. Vscode-free.
 */
export class DocumentHashes {
  private readonly known = new Map<string, { version: number; hash: string }>();

  constructor(private readonly hash: (text: string) => string) {}

  hashOf(uri: string, version: number, text: () => string): string {
    const known = this.known.get(uri);
    if (known?.version === version) {
      return known.hash;
    }
    const hash = this.hash(text());
    this.known.set(uri, { version, hash });
    return hash;
  }

  forget(uri: string): void {
    this.known.delete(uri);
  }

  clear(): void {
    this.known.clear();
  }
}
