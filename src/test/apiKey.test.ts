import { resolveApiKey } from '@/utils/apiKey';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/** Card 15: `.env` takes precedence over the shell for the Claude key. */
describe('resolveApiKey', () => {
  it('prefers the key in .env over the shell', () => {
    expect(resolveApiKey('ANTHROPIC_API_KEY=from-file\n', 'from-shell')).toBe(
      'from-file',
    );
  });

  it('falls back to the shell when .env has no key, or no .env exists', () => {
    expect(resolveApiKey('OTHER=1\n', 'from-shell')).toBe('from-shell');
    expect(resolveApiKey('ANTHROPIC_API_KEY=\n', 'from-shell')).toBe(
      'from-shell',
    );
    expect(resolveApiKey(undefined, 'from-shell')).toBe('from-shell');
  });

  it('has no key when neither source has one', () => {
    expect(resolveApiKey('OTHER=1\n', undefined)).toBeUndefined();
    expect(resolveApiKey(undefined, '')).toBeUndefined();
  });

  it('drops a key removed from .env instead of keeping the old one', () => {
    expect(resolveApiKey('ANTHROPIC_API_KEY=old\n', undefined)).toBe('old');
    expect(resolveApiKey('# key removed\n', undefined)).toBeUndefined();
  });
});
