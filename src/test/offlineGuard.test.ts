import * as fs from 'fs';
import * as path from 'path';

/**
 * Card 18 (BA-18): the default `npm test` is offline and free (constitution principle X). This
 * file proves the guard itself: the real client can't load, the billed tests aren't collected,
 * and no other source file can construct a client. See ARCHITECTURE.md, "Verification (card 18)".
 */

const ROOT = path.join(__dirname, '..', '..');

interface JestConfig {
  readonly testPathIgnorePatterns?: readonly string[];
  readonly testMatch?: readonly string[];
  readonly setupFiles?: readonly string[];
  readonly moduleNameMapper?: Readonly<Record<string, string>>;
}

function defaultConfig(): JestConfig {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'),
  ) as { readonly jest: JestConfig; readonly scripts: Record<string, string> };
  return pkg.jest;
}

function sourceFiles(): string[] {
  return fs
    .readdirSync(path.join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => file.split(path.sep).join('/'))
    .filter((file) => !file.startsWith('test/'));
}

describe('the offline guard (card 18)', () => {
  // `requireActual` resolves through the default config's module mapping but skips mocks, so it
  // shows what any offline file without its own mock would get.
  it('refuses to load the real client by its alias', () => {
    expect(() => jest.requireActual('@/utils/claude')).toThrow(
      /must not be loaded by offline tests/,
    );
  });

  it('refuses to load the real client by a relative path', () => {
    expect(() => jest.requireActual('../utils/claude')).toThrow(
      /must not be loaded by offline tests/,
    );
  });

  it('leaves the billed heuristic tests out of the default run and loads no .env', () => {
    const config = defaultConfig();
    expect(config.testPathIgnorePatterns).toContain(
      '<rootDir>/src/test/creational/',
    );
    expect(config.setupFiles ?? []).not.toContain('dotenv/config');
  });

  it('runs the billed heuristic tests only through their own config', () => {
    const live = fs.readFileSync(
      path.join(ROOT, 'jest.live.config.js'),
      'utf8',
    );
    expect(live).toContain("testMatch: ['<rootDir>/src/test/creational/");
    expect(live).toContain("setupFiles: ['dotenv/config']");
  });

  it('constructs an Anthropic client only in src/utils/claude.ts', () => {
    const constructing = sourceFiles().filter((file) =>
      /new Anthropic\b/.test(
        fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'),
      ),
    );
    expect(constructing).toEqual(['utils/claude.ts']);
  });
});
