import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

const leaseKey = (jobName: string): string => `cron-leader:${jobName}`;

/** Minimal logger shape both acquisition helpers and {@link WithCronLeaseOptions} accept. */
export interface CronLeaseLogger {
  warn: (message: string) => void;
}

const acquireErrorMessage = (jobName: string, err: unknown): string =>
  `cron-leader: failed to acquire the ${jobName} lease (Redis error) — treating as not-acquired, skipping this tick: ${err instanceof Error ? err.message : String(err)}`;

/**
 * Default lease window for {@link withCronLease}. Deliberately INDEPENDENT of the
 * sweep interval (see TOK-BUG-040 on {@link withCronLease}): it only has to
 * outlast one renewal round-trip, because the happy path releases the lease when
 * the sweep finishes. Its real job is bounding how long a CRASHED pod's lease
 * blocks the next one.
 */
export const DEFAULT_CRON_LEASE_TTL_MS = 60_000;

/** Renew at a third of the TTL, so two consecutive renewals may fail before the lease lapses. */
const RENEW_FRACTION = 3;

// Compare-and-act so a pod can only ever renew/release the lease it actually
// holds. Without the token check, a pod whose lease had already lapsed (and been
// taken by another pod) would delete or extend the NEW holder's lease.
const RENEW_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

/**
 * Acquire a short-TTL Redis leader lease for a scheduled job.
 *
 * Issues a `SET NX PX` command. Only one pod wins per TTL window, so crons
 * and startup reconcilers run on exactly one replica at a time.
 *
 * NOTE: this is the RELEASE-LESS form — the lease can only lapse by TTL, so the
 * TTL must stay strictly under the sweep interval or the winner's own lease is
 * still live at the next tick and every pod skips it (the sweep then runs every
 * OTHER tick). That constraint is what makes it unsuitable for a sweep whose
 * runtime can approach its interval; use {@link withCronLease} there.
 *
 * RES-TOK-1: this NEVER throws. A Redis error during the SET itself (the
 * connection is down, not "another pod holds the lease") is caught, logged
 * via the optional `logger`, and treated identically to losing the race —
 * every call site already log-and-skips on a `false` return, so this keeps
 * a Redis blip at a cron tick from becoming an unhandled rejection (which
 * process-guards.ts turns into a full process exit) instead of a skipped
 * tick.
 *
 * @param redis  ioredis client
 * @param jobName  Unique name for the job (e.g. 'billing-export-cron')
 * @param ttlMs  Lease duration in ms. Must be less than the sweep interval.
 * @param logger  Optional — warned when the SET itself errors (distinct from losing the race).
 * @returns true if this pod acquired the lease (should proceed); false if another pod holds it, or Redis errored (should skip).
 */
export async function tryAcquireCronLease(redis: Redis, jobName: string, ttlMs: number, logger?: CronLeaseLogger): Promise<boolean> {
  try {
    // ioredis set(key, value, 'PX', ms, 'NX'): atomically SET only if Not eXists,
    // with a PX millisecond expiry. Returns 'OK' on success, null when the key
    // already exists (another pod holds the lease).
    const result = await redis.set(leaseKey(jobName), '1', 'PX', ttlMs, 'NX');
    return result === 'OK';
  } catch (err: unknown) {
    logger?.warn(acquireErrorMessage(jobName, err));
    return false;
  }
}

/**
 * Acquire a lease and get back the token needed to renew/release it.
 * null = another pod holds it, OR (RES-TOK-1) Redis errored during the SET —
 * both cases are "not acquired" to the caller; see {@link tryAcquireCronLease}
 * for why this never throws.
 */
export async function acquireCronLease(redis: Redis, jobName: string, ttlMs: number, logger?: CronLeaseLogger): Promise<string | null> {
  const token = randomUUID();
  try {
    const result = await redis.set(leaseKey(jobName), token, 'PX', ttlMs, 'NX');
    return result === 'OK' ? token : null;
  } catch (err: unknown) {
    logger?.warn(acquireErrorMessage(jobName, err));
    return null;
  }
}

/** Push this pod's lease out by another full TTL. false = we no longer hold it (lapsed, or taken over). */
export async function renewCronLease(redis: Redis, jobName: string, token: string, ttlMs: number): Promise<boolean> {
  const result = await redis.eval(RENEW_SCRIPT, 1, leaseKey(jobName), token, String(ttlMs));
  return result === 1;
}

/** Hand the lease back early so the next tick can acquire it. false = it was not ours to release. */
export async function releaseCronLease(redis: Redis, jobName: string, token: string): Promise<boolean> {
  const result = await redis.eval(RELEASE_SCRIPT, 1, leaseKey(jobName), token);
  return result === 1;
}

export type CronLeaseOutcome<T> = { acquired: true; result: T } | { acquired: false; result?: undefined };

export interface WithCronLeaseOptions {
  /** Lease window; also sets the renewal cadence (ttlMs / 3). Defaults to {@link DEFAULT_CRON_LEASE_TTL_MS}. */
  ttlMs?: number;
  /** Warned on a lost lease mid-sweep — the one signal that two pods may now be sweeping concurrently. */
  logger?: { warn: (message: string) => void };
}

/**
 * TOK-BUG-040 — run `fn` under a leader lease that actually covers the sweep's
 * own runtime.
 *
 * `tryAcquireCronLease` on its own forces an impossible choice, because nothing
 * ever releases the lease: a TTL >= the interval leaves the winner's lease live
 * at the next tick (the sweep runs every OTHER tick), while a TTL < the interval
 * — the 0.8 multiplier the schedulers were using — means any sweep running
 * longer than 80% of its interval LOSES mutual exclusion mid-run and a second
 * pod starts a concurrent sweep. For the billing reconciler that was a 12-minute
 * window against BATCH_LIMIT orgs of Postgres work per tick.
 *
 * This resolves it the standard way: a per-acquisition token, periodic renewal
 * while `fn` runs, and an explicit compare-and-delete release when it finishes.
 * The TTL is then free to be independent of the interval — it only bounds how
 * long a crashed pod blocks its successor — and a long sweep holds exclusion for
 * as long as it genuinely needs.
 *
 * A failed renewal is logged, not fatal: `fn` has no cancellation contract, and
 * killing an in-flight sweep mid-write is worse than finishing it. Every sweep
 * wired to this is idempotent, so the residual overlap is safe; the warning is
 * how ops learn the TTL is too tight for the workload.
 */
export async function withCronLease<T>(redis: Redis, jobName: string, fn: () => Promise<T>, opts: WithCronLeaseOptions = {}): Promise<CronLeaseOutcome<T>> {
  const ttlMs = opts.ttlMs ?? DEFAULT_CRON_LEASE_TTL_MS;
  // RES-TOK-1: forward opts.logger so a Redis error during acquisition (not
  // just "another pod holds it") gets the same visibility as a lost race —
  // acquireCronLease never throws, so this can't become an unhandled
  // rejection regardless of whether the caller wraps withCronLease itself.
  const token = await acquireCronLease(redis, jobName, ttlMs, opts.logger);
  if (!token) return { acquired: false };

  const renewTimer = setInterval(
    () => {
      renewCronLease(redis, jobName, token, ttlMs)
        .then((held) => {
          if (!held) opts.logger?.warn(`cron-leader: lost the ${jobName} lease mid-sweep — another pod may now be sweeping concurrently (raise its lease TTL)`);
        })
        .catch((err: unknown) => opts.logger?.warn(`cron-leader: failed to renew the ${jobName} lease: ${err instanceof Error ? err.message : String(err)}`));
    },
    Math.max(1, Math.floor(ttlMs / RENEW_FRACTION)),
  );
  // Never let the renewal timer alone keep the process alive.
  renewTimer.unref();

  try {
    return { acquired: true, result: await fn() };
  } finally {
    clearInterval(renewTimer);
    // Release failures are non-fatal — the TTL is the backstop.
    await releaseCronLease(redis, jobName, token).catch((err: unknown) => opts.logger?.warn(`cron-leader: failed to release the ${jobName} lease: ${err instanceof Error ? err.message : String(err)}`));
  }
}
