import { Inject, Injectable, Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { PeriodType, ttlSecondsUntilEndOfPeriod } from '../../shared/period.helpers.js';

const PERIODS: PeriodType[] = ['day', 'week', 'month', 'year'];

function key(orgId: string, p: PeriodType, periodStart: Date): string {
  return `crspent:${orgId}:${p}:${periodStart.toISOString()}`;
}

// Atomic INCRBY + EXPIRE. A two-command pipeline (INCRBY then EXPIRE) can leave
// a freshly-created key with no TTL if the process dies or the pipeline
// partially fails between the two commands — old-period keys then accumulate in
// Redis forever. Doing both in one Lua body makes the increment-and-expire a
// single atomic server-side operation. EXPIRE is unconditional so re-incrementing
// an existing key also refreshes its TTL to the end of the period.
const INCR_AND_EXPIRE_LUA = `
local v = redis.call('INCRBY', KEYS[1], ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[2])
return v
`;

// Compare-and-swap SET EX — writes only if the key's CURRENT value still
// equals ARGV[1] (the value the caller read earlier). ARGV[1] == '' is the
// "expected ABSENT" sentinel: a real crspent value is always a signed
// base-10 integer string, so it can never legitimately equal ''. Doing the
// GET-compare-SET as one atomic Lua body (same pattern as INCR_AND_EXPIRE_LUA
// above) closes the window a separate GET-then-SET would leave open between
// the check and the write. Returns 1 if the write happened, 0 if the current
// value no longer matched (a concurrent write raced the caller).
const SET_IF_MATCH_LUA = `
local current = redis.call('GET', KEYS[1])
local expectedAbsent = (ARGV[1] == '')
if (expectedAbsent and current == false) or (not expectedAbsent and current == ARGV[1]) then
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
  return 1
end
return 0
`;

/**
 * Period-keyed Redis cache of SPENT micro-credits per org (Flux Credit Core
 * Task 12). Mirrors BalanceCacheService's mechanics exactly (same atomic
 * INCRBY+EXPIRE Lua body, same TTL helper, same per-period key shape) — the
 * only differences are the `crspent:` key prefix and micro-credit spend
 * semantics instead of cents.
 *
 * Write-path increments (UsageService.record / FlowComputeService.record) and
 * the drift-correcting hourly reconciler (CreditReconcilerService) were wired
 * in Workstream D Task 7. Cache keys track the same day/week/month/year
 * PeriodType buckets as BalanceCacheService (NOT the org's configured
 * CreditBillingPeriodENUM — CreditGateService.creditVerdict is what enforces
 * against the org's actual billing period, reading DB-authoritative sums
 * directly; this cache is a read accelerator + drift signal only, matching
 * this file's own setIfAbsent/setBalance doc comments).
 */
@Injectable()
export class CreditBalanceCacheService {
  private readonly logger = new Logger(CreditBalanceCacheService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly client: Redis) {
    this.client.on('error', (err) => this.logger.warn(`Redis error: ${err}`));
  }

  /** For use only in tests where you need to clear all keys for an org. */
  async clearOrg(orgId: string): Promise<void> {
    const stream = this.client.scanStream({ match: `crspent:${orgId}:*`, count: 1000 });
    const toDelete: string[] = [];
    for await (const keys of stream) {
      for (const k of keys as string[]) toDelete.push(k);
    }
    if (toDelete.length) await this.client.del(toDelete);
  }

  /** Returns each period's spent-micro value or null if cache-missing. */
  async getSpentMicro(orgId: string, periodStarts: Record<PeriodType, Date>): Promise<Record<PeriodType, bigint | null>> {
    const keys = PERIODS.map((p) => key(orgId, p, periodStarts[p]));
    const values = await this.client.mget(keys);
    const out = {} as Record<PeriodType, bigint | null>;
    PERIODS.forEach((p, i) => {
      out[p] = values[i] == null ? null : BigInt(values[i]);
    });
    return out;
  }

  /**
   * SET EX NX — only sets the value if the key does not already exist.
   *
   * Use on the cache-miss populate path. By using NX, a concurrent incrBy that
   * landed between the DB read and this populate call is preserved rather
   * than overwritten. If the key already has a value (whether from a prior
   * populate or from incrBy), this is a no-op.
   *
   * Do NOT use this to correct drift against DB truth — that's setBalance()
   * below (a compare-and-swap write, not NX).
   */
  async setIfAbsent(orgId: string, p: PeriodType, periodStart: Date, spentMicro: bigint, now: Date = new Date()): Promise<void> {
    await this.client.set(key(orgId, p, periodStart), spentMicro.toString(), 'EX', ttlSecondsUntilEndOfPeriod(p, periodStart, now), 'NX');
  }

  /**
   * Compare-and-swap SET EX — overwrites the value ONLY IF it still equals
   * `expectedCurrentRaw`, the exact raw string the caller read earlier (pass
   * `null` when the key was absent at read time). Returns whether the write
   * happened.
   *
   * TOK-BUG-011 residual (G): CreditReconcilerService reads a `crspent:`
   * value from a batch SCAN, then computes DB-authoritative truth over
   * several queries before writing the correction back — a legitimate
   * incrBy() from a new event can land in that window. The old unconditional
   * overwrite would silently discard that increment (self-healing only on
   * the NEXT hourly sweep — a real, if bounded, lost update). The CAS makes
   * the race safe: if the value changed since the read, the DB-truth value
   * computed here is now stale relative to the fresher cache, so skipping
   * the write — rather than stomping the concurrent increment — is correct;
   * the next hourly run recomputes truth against the newer cached value and
   * corrects normally.
   *
   * Use ONLY on the reconciler path (CreditReconcilerService) where DB truth
   * is authoritative. Never use this on the advisory cache-miss populate path
   * — that's setIfAbsent's job.
   */
  async setBalance(orgId: string, p: PeriodType, periodStart: Date, expectedCurrentRaw: string | null, spentMicro: bigint, now: Date = new Date()): Promise<boolean> {
    const result = await this.client.eval(
      SET_IF_MATCH_LUA,
      1,
      key(orgId, p, periodStart),
      expectedCurrentRaw ?? '',
      spentMicro.toString(),
      ttlSecondsUntilEndOfPeriod(p, periodStart, now).toString(),
    );
    return Number(result) === 1;
  }

  async incrBy(orgId: string, periodStarts: Record<PeriodType, Date>, deltaMicro: bigint): Promise<void> {
    for (const p of PERIODS) {
      const k = key(orgId, p, periodStarts[p]);
      const ttl = ttlSecondsUntilEndOfPeriod(p, periodStarts[p]);
      // Atomic INCRBY+EXPIRE in one EVAL so a newly-created key can never end up
      // without a TTL. delta is passed as a string to preserve bigint precision
      // (Redis does the integer math server-side).
      await this.client.eval(INCR_AND_EXPIRE_LUA, 1, k, deltaMicro.toString(), ttl.toString());
    }
  }
}
