import { acquireCronLease, releaseCronLease, renewCronLease, tryAcquireCronLease, withCronLease } from './cron-leader.helper.js';

/**
 * TOKSVC-TEST-010: tryAcquireCronLease gates single-pod execution for 5
 * schedulers (billing-export-cron, startup-reconciler, threshold-evaluator,
 * integrity-check, budget-reservation-reaper) but had no dedicated unit spec —
 * every caller's own test stubs redis.set to always return 'OK' (or deletes
 * the lease key in beforeEach), so the leader=false skip branch was never
 * exercised by anything.
 */
describe('tryAcquireCronLease', () => {
  it('returns true and issues SET NX PX with the right key/ttl when redis.set resolves OK', async () => {
    const set = jest.fn().mockResolvedValue('OK');
    const redis = { set } as unknown as import('ioredis').Redis;

    const result = await tryAcquireCronLease(redis, 'my-job', 60_000);

    expect(result).toBe(true);
    expect(set).toHaveBeenCalledWith('cron-leader:my-job', '1', 'PX', 60_000, 'NX');
  });

  it('returns false (leader=false) when redis.set returns null (another pod holds the lease)', async () => {
    const set = jest.fn().mockResolvedValue(null);
    const redis = { set } as unknown as import('ioredis').Redis;

    const result = await tryAcquireCronLease(redis, 'my-job', 60_000);

    expect(result).toBe(false);
  });

  // RES-TOK-1: at several scheduler call sites, the tryAcquireCronLease call
  // was NOT inside a try/catch (see startup-reconciler.service.ts's
  // onApplicationBootstrap, which has no try at all around this call). If
  // redis.set throws (a real Redis outage, not "another pod holds it"), that
  // exception must never escape tryAcquireCronLease as an unhandled
  // rejection — it should behave exactly like "another pod holds the lease":
  // log a warning and report not-acquired so the caller's existing
  // log-and-skip-tick branch handles it.
  describe('Redis error during acquisition (RES-TOK-1)', () => {
    it('resolves to false (never rejects) when redis.set throws', async () => {
      const set = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      const redis = { set } as unknown as import('ioredis').Redis;

      await expect(tryAcquireCronLease(redis, 'my-job', 60_000)).resolves.toBe(
        false,
      );
    });

    it('warns via the optional logger when redis.set throws', async () => {
      const set = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      const redis = { set } as unknown as import('ioredis').Redis;
      const logger = { warn: jest.fn() };

      await tryAcquireCronLease(redis, 'my-job', 60_000, logger);

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0][0]).toContain('my-job');
      expect(logger.warn.mock.calls[0][0]).toContain('ECONNREFUSED');
    });

    it('resolves to false (does not throw) when redis.set throws and no logger is passed', async () => {
      const set = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      const redis = { set } as unknown as import('ioredis').Redis;

      await expect(tryAcquireCronLease(redis, 'my-job', 60_000)).resolves.toBe(
        false,
      );
    });
  });
});

/**
 * TOK-BUG-040 — the release-less lease could not cover a sweep whose runtime
 * approaches its interval: a TTL under the interval lapses mid-sweep (two pods
 * sweep concurrently), a TTL over it halves the cadence. These cover the
 * token-guarded acquire/renew/release that lifts that constraint.
 */
describe('token-guarded cron lease', () => {
  const makeRedis = (overrides: Partial<{ set: jest.Mock; eval: jest.Mock }> = {}) => {
    const set = overrides.set ?? jest.fn().mockResolvedValue('OK');
    const evalFn = overrides.eval ?? jest.fn().mockResolvedValue(1);
    return { redis: { set, eval: evalFn } as unknown as import('ioredis').Redis, set, evalFn };
  };

  describe('acquireCronLease', () => {
    it('stores a DISTINCT token per acquisition and returns it', async () => {
      const { redis, set } = makeRedis();
      const a = await acquireCronLease(redis, 'my-job', 60_000);
      const b = await acquireCronLease(redis, 'my-job', 60_000);

      expect(a).toEqual(expect.any(String));
      expect(b).not.toBe(a); // a shared value would let one pod release another's lease
      expect(set).toHaveBeenNthCalledWith(1, 'cron-leader:my-job', a, 'PX', 60_000, 'NX');
    });

    it('returns null when another pod holds the lease', async () => {
      const { redis } = makeRedis({ set: jest.fn().mockResolvedValue(null) });
      expect(await acquireCronLease(redis, 'my-job', 60_000)).toBeNull();
    });

    // RES-TOK-1: same non-throwing contract as tryAcquireCronLease — a Redis
    // error during acquisition must resolve to "not acquired" (null), not an
    // unhandled rejection, since withCronLease's acquire step is not wrapped
    // by every caller.
    it('resolves to null (never rejects) and warns when redis.set throws', async () => {
      const { redis } = makeRedis({
        set: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      });
      const logger = { warn: jest.fn() };

      await expect(
        acquireCronLease(redis, 'my-job', 60_000, logger),
      ).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0][0]).toContain('my-job');
    });
  });

  it('renewCronLease reports whether WE still hold the lease', async () => {
    const { redis, evalFn } = makeRedis({ eval: jest.fn().mockResolvedValue(1) });
    expect(await renewCronLease(redis, 'my-job', 'tok-1', 60_000)).toBe(true);
    expect(evalFn).toHaveBeenCalledWith(expect.stringContaining('pexpire'), 1, 'cron-leader:my-job', 'tok-1', '60000');

    const taken = makeRedis({ eval: jest.fn().mockResolvedValue(0) });
    expect(await renewCronLease(taken.redis, 'my-job', 'tok-1', 60_000)).toBe(false);
  });

  it('releaseCronLease is a compare-and-delete — it never drops a lease taken over by another pod', async () => {
    const { redis, evalFn } = makeRedis({ eval: jest.fn().mockResolvedValue(1) });
    expect(await releaseCronLease(redis, 'my-job', 'tok-1')).toBe(true);
    expect(evalFn).toHaveBeenCalledWith(expect.stringContaining('del'), 1, 'cron-leader:my-job', 'tok-1');

    const notOurs = makeRedis({ eval: jest.fn().mockResolvedValue(0) });
    expect(await releaseCronLease(notOurs.redis, 'my-job', 'tok-1')).toBe(false);
  });

  describe('withCronLease', () => {
    it('runs fn when it wins, then RELEASES the lease so the very next tick can acquire it', async () => {
      const { redis, set, evalFn } = makeRedis();
      const fn = jest.fn().mockResolvedValue(7);

      const outcome = await withCronLease(redis, 'my-job', fn, { ttlMs: 60_000 });

      expect(outcome).toEqual({ acquired: true, result: 7 });
      const [, token] = set.mock.calls[0] as [string, string, string, number, string];
      // The release is what removes the "TTL must be < interval" constraint that
      // made a long sweep lose exclusion mid-run.
      expect(evalFn).toHaveBeenCalledWith(expect.stringContaining('del'), 1, 'cron-leader:my-job', token);
    });

    it('does NOT run fn and reports acquired:false when another pod holds the lease', async () => {
      const { redis, evalFn } = makeRedis({ set: jest.fn().mockResolvedValue(null) });
      const fn = jest.fn();

      expect(await withCronLease(redis, 'my-job', fn)).toEqual({ acquired: false });
      expect(fn).not.toHaveBeenCalled();
      expect(evalFn).not.toHaveBeenCalled(); // nothing to release — never ours
    });

    // RES-TOK-1: this is the scenario the audit flagged as a process-crash
    // risk — the acquire step (a redis.set call) rejecting because Redis
    // itself is down, not because another pod holds the lease. Before the
    // fix, this rejection propagated straight out of withCronLease; every
    // caller must resolve to "not acquired" the same way a lost-race does,
    // and the tick's own fn must never run.
    it('resolves to acquired:false (does not throw) and warns when Redis is down during acquisition (RES-TOK-1)', async () => {
      const { redis, evalFn } = makeRedis({
        set: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      });
      const fn = jest.fn();
      const logger = { warn: jest.fn() };

      await expect(
        withCronLease(redis, 'my-job', fn, { logger }),
      ).resolves.toEqual({ acquired: false });
      expect(fn).not.toHaveBeenCalled();
      expect(evalFn).not.toHaveBeenCalled(); // nothing to renew/release — never acquired
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0][0]).toContain('my-job');
    });

    it('releases the lease even when the sweep throws', async () => {
      const { redis, evalFn } = makeRedis();
      const boom = new Error('sweep exploded');

      await expect(withCronLease(redis, 'my-job', () => Promise.reject(boom))).rejects.toBe(boom);
      expect(evalFn).toHaveBeenCalledWith(expect.stringContaining('del'), 1, 'cron-leader:my-job', expect.any(String));
    });

    it('RENEWS while a long sweep is still running, so exclusion outlives the TTL', async () => {
      jest.useFakeTimers();
      try {
        const { redis, set, evalFn } = makeRedis();
        let finish!: () => void;
        const sweep = new Promise<void>((resolve) => {
          finish = resolve;
        });

        const pending = withCronLease(redis, 'my-job', () => sweep, { ttlMs: 900 });
        await Promise.resolve(); // let the acquire settle so the renew timer is armed
        await Promise.resolve();

        // TTL 900ms → renew every 300ms. Two renewals land while the sweep runs.
        await jest.advanceTimersByTimeAsync(700);
        const [, token] = set.mock.calls[0] as [string, string, string, number, string];
        const evalArgs = (): unknown[][] => evalFn.mock.calls as unknown[][];
        const renewals = evalArgs().filter((c) => String(c[0]).includes('pexpire'));
        expect(renewals.length).toBeGreaterThanOrEqual(2);
        expect(renewals[0]).toEqual([expect.stringContaining('pexpire'), 1, 'cron-leader:my-job', token, '900']);

        finish();
        await pending;

        // …and the renewals stop once the sweep is done.
        const afterFinish = evalArgs().filter((c) => String(c[0]).includes('pexpire')).length;
        await jest.advanceTimersByTimeAsync(1_000);
        expect(evalArgs().filter((c) => String(c[0]).includes('pexpire')).length).toBe(afterFinish);
      } finally {
        jest.useRealTimers();
      }
    });

    it('warns (but does not abort the in-flight sweep) when the lease is lost mid-run', async () => {
      jest.useFakeTimers();
      try {
        const { redis } = makeRedis({ eval: jest.fn().mockResolvedValue(0) }); // renew says "not yours"
        const logger = { warn: jest.fn() };
        let finish!: () => void;
        const sweep = new Promise<void>((resolve) => {
          finish = resolve;
        });

        const pending = withCronLease(redis, 'my-job', () => sweep, { ttlMs: 900, logger });
        await Promise.resolve();
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(400);

        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('lost the my-job lease mid-sweep'));
        finish();
        // The sweep still completes — every caller is idempotent, and killing a
        // half-written sweep is worse than finishing it.
        await expect(pending).resolves.toEqual({ acquired: true, result: undefined });
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
