import * as fs from 'fs';
import * as path from 'path';

/**
 * Card 18 (BA-18): the default `npm test` is offline and free (constitution principle X). This
 * file proves the guard itself: the real client can't load, the billed tests aren't collected,
 * and no other file can construct a client. See ARCHITECTURE.md, "Verification (card 18)".
 */

const ROOT = path.join(__dirname, '..', '..');

interface JestConfig {
  readonly testPathIgnorePatterns?: readonly string[];
  readonly testMatch?: readonly string[];
  readonly setupFiles?: readonly string[];
  readonly moduleNameMapper?: Readonly<Record<string, string>>;
  readonly resolver?: string;
}

function defaultConfig(): JestConfig {
  const pkg = JSON.parse(read('package.json')) as {
    readonly jest: JestConfig;
    readonly scripts: Record<string, string>;
  };
  return pkg.jest;
}

function read(file: string): string {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

/** Every TypeScript file under `src/` (tests included) and `scripts/`, relative to the root. */
function sourceFiles(): string[] {
  const self = path.relative(ROOT, __filename).split(path.sep).join('/');
  return ['src', 'scripts']
    .flatMap((dir) =>
      fs
        .readdirSync(path.join(ROOT, dir), {
          recursive: true,
          encoding: 'utf8',
        })
        .map((file) => `${dir}/${file.split(path.sep).join('/')}`),
    )
    .filter((file) => file.endsWith('.ts') && file !== self);
}

/** `new Anthropic`, or a default or namespace import (or `require`) of the SDK. */
const CLIENT_CLASS = new RegExp(
  [
    String.raw`new Anthropic\b`,
    String.raw`import\s+(\*\s+as\s+)?\w+\s*(,\s*\{[^}]*\}\s*)?from\s+['"]@anthropic-ai/sdk['"]`,
    String.raw`require\(\s*['"]@anthropic-ai/sdk['"]\s*\)`,
  ].join('|'),
);

describe('the offline guard (card 18)', () => {
  // `requireActual` resolves through the default config's resolver but skips mocks, so it shows
  // what any offline file without its own mock would get.
  it.each([
    ['its alias', '@/utils/claude'],
    ['its alias with an extension', '@/utils/claude.ts'],
    ['a relative path', '../utils/claude'],
    ['a relative path with an extension', '../utils/claude.ts'],
    ['an absolute path', path.join(ROOT, 'src', 'utils', 'claude.ts')],
  ])('refuses to load the real client by %s', (_form, specifier) => {
    expect(() => jest.requireActual(specifier)).toThrow(
      /must not be loaded by offline tests/,
    );
  });

  it('guards on the resolved file, so any import form is caught, and only in the default run', () => {
    expect(defaultConfig().resolver).toBe('<rootDir>/jest.offlineResolver.js');
    expect(read('jest.live.config.js')).not.toContain('resolver');
  });

  it('leaves the billed heuristic tests out of the default run and loads no .env', () => {
    const config = defaultConfig();
    expect(config.testPathIgnorePatterns).toContain(
      '<rootDir>/src/test/creational/',
    );
    expect(config.setupFiles ?? []).not.toContain('dotenv/config');
  });

  it('runs the billed heuristic tests only through their own config', () => {
    const live = read('jest.live.config.js');
    expect(live).toContain("testMatch: ['<rootDir>/src/test/creational/");
    expect(live).toContain("setupFiles: ['dotenv/config']");
  });

  // Tests and scripts are scanned too: a test that built its own client would bypass the resolver.
  it('constructs, or imports the class of, an Anthropic client only in src/utils/claude.ts', () => {
    const files = sourceFiles();
    expect(files).toContain('src/test/background/endToEnd.test.ts');
    expect(files.filter((file) => CLIENT_CLASS.test(read(file)))).toEqual([
      'src/utils/claude.ts',
    ]);
  });

  it('would catch a client built in a test', () => {
    expect(
      CLIENT_CLASS.test("import Anthropic from '@anthropic-ai/sdk';"),
    ).toBe(true);
    expect(CLIENT_CLASS.test("import * as Sdk from '@anthropic-ai/sdk';")).toBe(
      true,
    );
    expect(CLIENT_CLASS.test('const c = new Anthropic({ apiKey });')).toBe(
      true,
    );
    expect(
      CLIENT_CLASS.test("import { APIError } from '@anthropic-ai/sdk';"),
    ).toBe(false);
  });
});
