// Int tier: shared testcontainers (globalSetup) + per-worker DBs (intInfra) —
// parallel-safe, so no --runInBand. Regex isolates .int-spec.ts.
const base = require('./jest.config.cjs');

module.exports = {
  ...base,
  testRegex: '.*\\.int-spec\\.ts$',
  globalSetup: '<rootDir>/../test/int/global-setup.ts',
  globalTeardown: '<rootDir>/../test/int/global-teardown.ts',
  testTimeout: 120_000,
  maxWorkers: process.env.CI ? '50%' : 4,
  forceExit: true,
};
