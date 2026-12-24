/**
 * Coarse per-instance in-process rate limiter.
 *
 * Used as a fallback when Redis is unavailable — keeps some protection instead
 * of none. Each replica has its own independent state (not shared). This is
 * intentional: shared state requires Redis, which is exactly what's missing.
 *
 * The fallback limit is FALLBACK_MULTIPLIER × the Redis limit, giving a wide
 * enough window that legitimate bursts during a short Redis blip are not blocked
 * while still catching runaway callers.
 *
 * Buckets are pruned lazily on each call to prevent unbounded Map growth during
 * a prolonged Redis outage.
 */

/** How many times larger the in-process limit is compared to the Redis limit. */
const FALLBACK_MULTIPLIER = 10;

interface Bucket {
  count: number;
  expiresAt: number;
}

const buckets = new Map<string, Bucket>();

/** Evict all expired entries from the bucket map. Called on every increment. */
function pruneExpired(): void {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (bucket.expiresAt <= now) {
      buckets.delete(key);
    }
  }
}

/**
 * Increment the in-process counter for `key` and return whether the caller
 * is now blocked (count > limit * FALLBACK_MULTIPLIER).
 *
 * @param key  The throttle bucket key (same composite key used by Redis).
 * @param ttlMs  Window duration in milliseconds (mirrors the Redis TTL).
 * @param limit  The nominal Redis limit (fallback limit = limit × FALLBACK_MULTIPLIER).
 * @returns true if the caller should be blocked, false otherwise.
 */
export function inProcessIncrement(key: string, ttlMs: number, limit: number): boolean {
  pruneExpired();
  const now = Date.now();
  const existing = buckets.get(key);

  if (!existing || existing.expiresAt <= now) {
    // First hit in this window — start a fresh bucket.
    buckets.set(key, { count: 1, expiresAt: now + ttlMs });
    return false;
  }

  existing.count++;
  return existing.count > limit * FALLBACK_MULTIPLIER;
}

/**
 * Test-only: clear all in-process buckets. The bucket Map is module-scoped, so
 * without an explicit reset between tests a case that reuses a key (or a
 * reordering) would inherit a primed counter and pass/fail order-dependently.
 * Call from afterEach in any spec exercising the fallback path (token-svc-02-F7).
 */
export function resetInProcessBuckets(): void {
  buckets.clear();
}
