/**
 * Mirrors reconciler.cron-lease.spec.ts (TOKSVC-BUG-022) for the credit
 * reconciler: the lease TTL must stay strictly below the 60-min cron period,
 * and the lease name must be the DISTINCT `credit-reconciler` (not
 * `balance-reconciler` — the two reconcilers run independently and must not
 * contend for the same lease).
 *
 * ESM note: jest.unstable_mockModule + a dynamic import() of the SUT is the
 * documented jest-ESM module-mock pattern used throughout this repo.
 */
import { jest as jestEsm } from '@jest/globals';

type LeaseFn = (redis: unknown, jobName: string, ttlMs: number) => Promise<boolean>;
const tryAcquireCronLease = jest.fn() as jest.MockedFunction<LeaseFn>;
jestEsm.unstable_mockModule('../../shared/cron-leader.helper.js', () => ({ tryAcquireCronLease }));

// SUT imported AFTER the mock is registered.
const { CreditReconcilerService } = await import('./credit-reconciler.service.js');

const CRON_PERIOD_MS = 60 * 60 * 1000; // matches @Cron('0 * * * *') — top of every hour
const asDep = <T>(v: unknown): T => v as T;

function makeSvc() {
  // scanStream yields no keys, so the SCAN loop and processBatch never run —
  // no other dep (usageRepo / flowComputeRepo / cache) is exercised.
  const scanStream = jest.fn(() => (async function* emptyScan() {})());
  const redis = { scanStream };
  const svc = new CreditReconcilerService(asDep(redis), asDep({}), asDep({}), asDep({}));
  return { svc, scanStream };
}

describe('CreditReconcilerService — credit-reconciler cron lease', () => {
  beforeEach(() => tryAcquireCronLease.mockReset());

  it('acquires the credit-reconciler lease with a TTL strictly shorter than the 60-min cron period', async () => {
    tryAcquireCronLease.mockResolvedValue(true);
    const { svc } = makeSvc();

    await svc.run();

    expect(tryAcquireCronLease).toHaveBeenCalledTimes(1);
    const [, jobName, ttlMs] = tryAcquireCronLease.mock.calls[0];
    expect(jobName).toBe('credit-reconciler');
    expect(ttlMs).toBeLessThan(CRON_PERIOD_MS);
    expect(ttlMs).toBeGreaterThan(0);
  });

  it('runs the sweep when the lease is acquired', async () => {
    tryAcquireCronLease.mockResolvedValue(true);
    const { svc, scanStream } = makeSvc();

    await svc.run();

    expect(scanStream).toHaveBeenCalled(); // scanned the crspent:* keyspace
  });

  it('skips the sweep and returns zeros when another pod already holds the lease', async () => {
    tryAcquireCronLease.mockResolvedValue(false);
    const { svc, scanStream } = makeSvc();

    const result = await svc.run();

    expect(scanStream).not.toHaveBeenCalled();
    expect(result).toEqual({ scanned: 0, corrected: 0 });
  });
});
