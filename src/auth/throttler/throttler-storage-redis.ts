import { Inject, Injectable, Logger } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface.js';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { inProcessIncrement } from './in-process-limiter.js';

/**
 * Redis-backed implementation of @nestjs/throttler v6's ThrottlerStorage interface.
 *
 * Bucket key format: `thr:<throttlerName>:<tracker>` so both the named throttler
 * (org / admin) AND the tracker (api-key id) participate in the bucket
 * identity. TTL is fixed-window (no sliding window in v1).
 */

/**
 * Atomic INCR + conditional PEXPIRE (only on first creation) + PTTL read, all
 * in a single Lua body. This prevents the race window between a separate INCR
 * and PEXPIRE where a process crash or network blip could leave the key with no
 * TTL, locking the throttle bucket forever.
 *
 * Returns a two-element array: [count, pttl].
 *   - count: the post-increment value
 *   - pttl:  remaining TTL in milliseconds (-1 means no expiry set — should
 *            never happen with this script; -2 means key does not exist which
 *            also should not happen).
 *
 * PEXPIRE is applied ONLY when count === 1 (first hit in the window) so that
 * subsequent hits inside the same window do NOT push the expiry forward,
 * preserving fixed-window semantics.
 */
const INCR_AND_PEXPIRE_LUA = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local pttl = redis.call('PTTL', KEYS[1])
return {count, pttl}
`;

/**
 * How long a failed Redis call is remembered. A frozen Redis keeps its connection
 * open and costs every caller the whole command timeout, so after one failure
 * requests go straight to the fallback, and one request per interval tries again.
 */
const RETRY_REDIS_AFTER_MS = 5_000;

@Injectable()
export class ThrottlerStorageRedis implements ThrottlerStorage {
  private readonly logger = new Logger(ThrottlerStorageRedis.name);

  /** Performance-clock time from which Redis may be tried again; null while it works. */
  private retryAt: number | null = null;

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async increment(key: string, ttl: number, limit: number, _blockDuration: number, throttlerName: string): Promise<ThrottlerStorageRecord> {
    const compositeKey = `thr:${throttlerName}:${key}`;

    try {
      // Without a connection the command would only wait to be rejected, and every
      // request would wait with it.
      if (this.redis.status !== 'ready') throw new Error(`Redis is not ready (${this.redis.status})`);
      if (this.retryAt !== null) {
        if (performance.now() < this.retryAt) return this.fallback(compositeKey, ttl, limit);
        this.retryAt = performance.now() + RETRY_REDIS_AFTER_MS; // this request tries; the others keep using the fallback
      }
      // ioredis returns the Lua array as a JS array; we assert the known shape
      // [count, pttl] — both integers.
      const result = (await this.redis.eval(INCR_AND_PEXPIRE_LUA, 1, compositeKey, ttl.toString())) as [number, number];
      this.retryAt = null;
      const [total, pttl] = result;
      const isBlocked = total > limit;
      // TOKSVC-BUG-017: @nestjs/throttler's ThrottlerGuard writes timeToExpire /
      // timeToBlockExpire straight into the Retry-After and X-RateLimit-Reset
      // headers and its built-in storage returns them in SECONDS. Both pttl and
      // ttl here are milliseconds, so return the ceil-to-seconds conversion —
      // returning raw ms made Retry-After ~1000× too large (a 1 s window yielded
      // "Retry-After: 1000", i.e. 16+ minutes of over-conservative back-off).
      const timeToExpireSec = Math.ceil((pttl > 0 ? pttl : ttl) / 1000);
      return {
        totalHits: total,
        timeToExpire: timeToExpireSec,
        isBlocked,
        timeToBlockExpire: isBlocked ? timeToExpireSec : 0,
      };
    } catch (err) {
      // Redis is unavailable. Degrade to an in-process per-instance fallback
      // rather than failing fully open (no protection at all). The fallback limit
      // is 10× the Redis limit — wide enough for legitimate burst during a short
      // blip; tight enough to block runaway callers. Per-replica state is
      // intentional: shared state requires Redis, which is exactly what's missing.
      this.logger.warn('ThrottlerStorageRedis: Redis error — falling back to in-process limiter', {
        key: compositeKey,
        error: err instanceof Error ? err.message : String(err),
      });
      // A lost connection shows in the client's status and needs no memory.
      if (this.redis.status === 'ready') this.retryAt = performance.now() + RETRY_REDIS_AFTER_MS;
      return this.fallback(compositeKey, ttl, limit);
    }
  }

  private fallback(compositeKey: string, ttl: number, limit: number): ThrottlerStorageRecord {
    const isBlocked = inProcessIncrement(compositeKey, ttl, limit);
    // TOKSVC-BUG-017: same seconds contract as the Redis path — convert the
    // ms ttl to ceil-seconds for the Retry-After / X-RateLimit-Reset headers.
    const ttlSec = Math.ceil(ttl / 1000);
    return {
      totalHits: isBlocked ? limit + 1 : 1,
      timeToExpire: ttlSec,
      isBlocked,
      timeToBlockExpire: isBlocked ? ttlSec : 0,
    };
  }
}
