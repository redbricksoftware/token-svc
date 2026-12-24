import { parsePositiveIntEnv } from './env-int.helper.js';

describe('parsePositiveIntEnv', () => {
  const ENV_KEY = 'TEST_POSITIVE_INT_ENV';
  let original: string | undefined;

  beforeEach(() => {
    original = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
  });

  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = original;
  });

  it('returns the default when unset', () => {
    expect(parsePositiveIntEnv(ENV_KEY, 42)).toBe(42);
  });

  it('returns the parsed value when a valid positive integer', () => {
    process.env[ENV_KEY] = '7';
    expect(parsePositiveIntEnv(ENV_KEY, 42)).toBe(7);
  });

  it.each(['0', '-1', 'not-a-number', '1.5', ''])('falls back to the default for invalid value %p', (value) => {
    process.env[ENV_KEY] = value;
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(parsePositiveIntEnv(ENV_KEY, 42)).toBe(42);
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining(ENV_KEY));
    stderrSpy.mockRestore();
  });
});
