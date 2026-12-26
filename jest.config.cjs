// Unit-test config — native ESM via ts-jest (mirrors runner/eval-svc).
// Requires NODE_OPTIONS=--experimental-vm-modules (set in package.json scripts);
// jest 30 + ts-jest default-esm throws "Cannot use import statement outside a
// module" without it. test:int reuses this config (overrides testRegex via CLI).
module.exports = {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { useESM: true, tsconfig: '<rootDir>/../tsconfig.test.json' }],
  },
  // @nestjs/throttler is still CommonJS and require()s the ESM-only Nest 12. Load
  // Nest first, or Jest rejects that require as an ESM cycle.
  setupFiles: ['reflect-metadata', '@nestjs/common', '@nestjs/core'],
  setupFilesAfterEnv: ['<rootDir>/../test-support/jest-esm-globals.ts'],
  collectCoverageFrom: [
    '**/*.ts',
    '!**/*.spec.ts',
    '!**/*.int.spec.ts',
    '!**/*.int-spec.ts',
    '!**/*.e2e-spec.ts',
    '!**/*.entity.ts',
    '!**/*.module.ts',
    '!**/migrations/**',
    '!**/testing/**',
    '!**/test/**',
    '!**/main.ts',
    '!**/instrument.ts',
    '!**/data-source.ts',
    '!**/index.ts',
    '!**/db/migrate.ts',
    '!**/db/runMigrations.ts',
  ],
  coverageDirectory: '../coverage',
};
