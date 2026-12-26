import { jest } from '@jest/globals';
import { inProcessIncrement, resetInProcessBuckets } from './in-process-limiter.js';

describe('in-process-limiter', () => {
  afterEach(() => {
    resetInProcessBuckets();
    jest.useRealTimers();
  });

  it('allows up to limit * 10 hits in window, then blocks until TTL expires', () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);

    for (let i = 0; i < 20; i++) {
      expect(inProcessIncrement('org:1', 1000, 2)).toBe(false);
    }
    expect(inProcessIncrement('org:1', 1000, 2)).toBe(true);

    jest.advanceTimersByTime(1001);
    expect(inProcessIncrement('org:1', 1000, 2)).toBe(false);
  });

  it('isolates buckets by key and prunes expired entries', () => {
    jest.useFakeTimers();
    jest.setSystemTime(2_000_000);

    expect(inProcessIncrement('a', 100, 1)).toBe(false);
    jest.advanceTimersByTime(150);
    // Triggers pruneExpired() of key 'a'
    expect(inProcessIncrement('b', 1000, 1)).toBe(false);
    expect(inProcessIncrement('a', 1000, 1)).toBe(false);
  });
});
