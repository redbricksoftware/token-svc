/**
 * Integration tests for ThrottlerStorageRedis.
 *
 * Covers two separate concerns:
 * 1. Atomic TTL — after the first increment on a fresh key, the key MUST have
 *    a positive TTL (no orphaned no-TTL key that locks a bucket forever).
 * 2. Graceful degradation on Redis error — when the underlying Redis client
 *    rejects, increment() must NOT throw; it degrades to an in-process
 *    per-instance fallback limiter (`in-process-limiter.ts`) rather than
 *    failing fully open. The first call returns a non-blocking record
 *    (totalHits=1); blocking only engages once the in-process fallback ceiling
 *    (FALLBACK_MULTIPLIER × the Redis limit = 10×) is exceeded. This keeps some
 *    protection during a Redis outage instead of none.
 */

import { Redis } from 'ioredis';
import { resetInProcessBuckets } from './in-process-limiter.js';
import { ThrottlerStorageRedis } from './throttler-storage-redis.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(90_000);

describe('ThrottlerStorageRedis (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let redis: Redis;
  let storage: ThrottlerStorageRedis;

  beforeAll(async () => {
    infra = await acquireIntInfra();
    redis = new Redis(infra.redisUrl, { maxRetriesPerRequest: null });
    // Before the connection is ready, increment() uses the in-process fallback.
    await new Promise<void>((resolve) => redis.once('ready', () => resolve()));
    storage = new ThrottlerStorageRedis(redis);
  });

  afterAll(async () => {
    await redis.quit();
  });

  afterEach(async () => {
    await redis.flushdb();
    // The in-process fallback limiter keeps its bucket Map at module scope; clear
    // it so cases are independent of execution order / key reuse (token-svc-02-F7).
    resetInProcessBuckets();
  });

  describe('atomic TTL (no orphaned no-TTL key)', () => {
    it('fresh key has pttl > 0 immediately after first increment', async () => {
      const ttl = 1000; // 1 second in ms
      const result = await storage.increment('test-key-1', ttl, 10, 0, 'org');

      // The returned record must reflect the TTL
      expect(result.totalHits).toBe(1);
      expect(result.timeToExpire).toBeGreaterThan(0);
      expect(result.isBlocked).toBe(false);

      // The key itself MUST have a positive TTL in Redis — no orphan
      const compositeKey = 'thr:org:test-key-1';
      const pttl = await redis.pttl(compositeKey);
      expect(pttl).toBeGreaterThan(0);
    });

    it('subsequent increments preserve TTL (key does not become no-TTL)', async () => {
      const ttl = 2000;
      // First increment creates the key
      await storage.increment('test-key-2', ttl, 10, 0, 'org');
      // Second increment on existing key
      const result = await storage.increment('test-key-2', ttl, 10, 0, 'org');

      expect(result.totalHits).toBe(2);

      const compositeKey = 'thr:org:test-key-2';
      const pttl = await redis.pttl(compositeKey);
      expect(pttl).toBeGreaterThan(0);
    });

    // TOKSVC-BUG-017: ThrottlerGuard writes timeToExpire straight into the
    // Retry-After / X-RateLimit-Reset headers and expects SECONDS. A 5 s window
    // must report ~5, never 5000 (ms) — otherwise well-behaved clients back off
    // ~1000× too long.
    it('returns timeToExpire in SECONDS, not milliseconds (Retry-After contract)', async () => {
      const ttl = 5000; // 5 s expressed in ms
      const result = await storage.increment('seconds-key', ttl, 10, 0, 'org');
      expect(result.timeToExpire).toBeGreaterThan(0);
      expect(result.timeToExpire).toBeLessThanOrEqual(5);
    });

    it('reports isBlocked=true when totalHits exceeds limit', async () => {
      const ttl = 1000;
      const limit = 2;
      await storage.increment('test-key-3', ttl, limit, 0, 'org');
      await storage.increment('test-key-3', ttl, limit, 0, 'org');
      const result = await storage.increment('test-key-3', ttl, limit, 0, 'org');

      expect(result.totalHits).toBe(3);
      expect(result.isBlocked).toBe(true);
      expect(result.timeToBlockExpire).toBeGreaterThan(0);
    });
  });

  describe('graceful degradation on Redis error (in-process fallback)', () => {
    it('first call on a broken Redis client is non-blocking (totalHits=1, isBlocked=false)', async () => {
      // Inject a broken redis client whose eval always rejects.
      const brokenRedis = {
        status: 'ready',
        eval: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      } as unknown as Redis;

      const failingStorage = new ThrottlerStorageRedis(brokenRedis);

      // Unique key so the module-level in-process bucket map does not bleed
      // across tests in this file.
      const result = await failingStorage.increment('fallback-first-call', 1000, 10, 0, 'org');

      // The in-process fallback starts a fresh bucket → first hit is allowed.
      expect(result.totalHits).toBe(1);
      expect(result.isBlocked).toBe(false);
      expect(result.timeToBlockExpire).toBe(0);
      // TOKSVC-BUG-017: timeToExpire falls back to the passed ttl converted to
      // seconds — ceil(1000 ms / 1000) = 1, not the raw 1000 ms.
      expect(result.timeToExpire).toBe(1);
    });

    it('blocks once the in-process fallback ceiling (10× the limit) is exceeded', async () => {
      const brokenRedis = {
        status: 'ready',
        eval: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      } as unknown as Redis;

      const failingStorage = new ThrottlerStorageRedis(brokenRedis);

      const limit = 10;
      const ttl = 60_000; // wide window so the bucket does not expire mid-loop
      // FALLBACK_MULTIPLIER is 10, so the fallback ceiling is limit × 10 = 100;
      // hit number 101 is the first to be blocked.
      const key = 'fallback-ceiling';

      let lastResult;
      // Drive up to and one past the ceiling.
      for (let i = 0; i < limit * 10; i++) {
        lastResult = await failingStorage.increment(key, ttl, limit, 0, 'org');
        // Every call up to and including the ceiling stays non-blocking.
        expect(lastResult.isBlocked).toBe(false);
      }

      // One more call crosses the ceiling and must block.
      const blocked = await failingStorage.increment(key, ttl, limit, 0, 'org');
      expect(blocked.isBlocked).toBe(true);
      // When blocked, the fallback reports totalHits = limit + 1 and a positive
      // block-expiry equal to the passed ttl converted to seconds (TOKSVC-BUG-017):
      // ceil(60000 ms / 1000) = 60.
      const ttlSec = Math.ceil(ttl / 1000);
      expect(blocked.totalHits).toBe(limit + 1);
      expect(blocked.timeToBlockExpire).toBe(ttlSec);
      expect(blocked.timeToExpire).toBe(ttlSec);
    });
  });
});
