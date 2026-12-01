// Card 18 (BA-18): the default (offline) run's resolver. Whatever specifier reaches the real
// Claude client (`@/utils/claude`, `../utils/claude`, `./claude`, with or without `.ts`), it
// resolves to `src/test/support/forbiddenClaude.ts`, which throws on load. Matching the resolved
// file rather than the specifier means no import form slips past. The billed tests run through
// `jest.live.config.js`, which doesn't use this resolver.
const path = require('path');

const key = (file) =>
  process.platform === 'win32'
    ? path.resolve(file).toLowerCase()
    : path.resolve(file);

const REAL_CLIENT = key(path.join(__dirname, 'src', 'utils', 'claude.ts'));
const FORBIDDEN = path.join(
  __dirname,
  'src',
  'test',
  'support',
  'forbiddenClaude.ts',
);

module.exports = (request, options) => {
  const resolved = options.defaultResolver(request, options);
  return key(resolved) === REAL_CLIENT ? FORBIDDEN : resolved;
};
