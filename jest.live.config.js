// Card 18 (BA-18): the billed heuristic tests, which call the real Claude API through
// src/test/support/analyseLive.ts. Run only through `npm run test:live`, and only when the
// person paying asks; the default `npm test` excludes this folder and forbids the real client.
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/test/creational/**/*.test.ts'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
  },
  setupFiles: ['dotenv/config'],
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      {
        tsconfig: {
          esModuleInterop: true,
          isolatedModules: true,
        },
      },
    ],
  },
};
