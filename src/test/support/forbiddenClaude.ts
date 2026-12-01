/**
 * Card 18 (BA-18): what `src/utils/claude.ts` resolves to in the default (offline) test run,
 * whatever the import form (`jest.offlineResolver.js`). Loading the real client there is a bug:
 * it could read a key and make a billed call. Offline tests use a fake client; the billed
 * heuristic tests run only through `npm run test:live`. A file's own
 * `jest.mock('@/utils/claude', …)` factory still replaces this module.
 */
throw new Error(
  '@/utils/claude must not be loaded by offline tests: inject a fake client, or put a billed test under src/test/creational/ and run it with `npm run test:live`',
);
