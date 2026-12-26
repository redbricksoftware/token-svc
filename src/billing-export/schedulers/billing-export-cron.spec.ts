/**
 * Unit tests for BillingExportCron — focused on the BILL-6 day-clamp math.
 *
 * The cron clamps `billingExportDayOfMonth` to the number of days in the
 * CURRENT (cron-run) month so that orgs configured for day 29–31 still fire
 * in short months (e.g. February).
 *
 * We exercise the math by mocking the system clock (jest.setSystemTime) and
 * all I/O dependencies, then asserting whether `enqueueIfMissing` is called.
 */

// BillingExportCron is imported after top-level await (ESM).
const { BillingExportCron } = await import('./billing-export-cron.js');

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

interface OrgStub {
  id: string;
  billingExportDayOfMonth: number;
  isActive: boolean;
}

function makeOrg(billingExportDayOfMonth: number): OrgStub {
  return { id: 'org-1', billingExportDayOfMonth, isActive: true };
}

function makeDeps(orgs: OrgStub[]) {
  // Mock redis: set always returns 'OK' so the leader lease is acquired.
  const redis = { set: jest.fn().mockResolvedValue('OK') };
  const orgRepo = { find: jest.fn().mockResolvedValue(orgs) };
  const runRepo = {
    // Return a fake "existing row" for each org so the catch-up sweep treats
    // all orgs as already having a row and doesn't call enqueueIfMissing a
    // second time. The primary-path assertions only care about the main loop.
    find: jest.fn().mockResolvedValue(orgs.map((o) => ({ orgId: o.id }))),
    // periodHasEvents (TOKSVC-PERF-011) now runs a SELECT EXISTS(...) probe.
    manager: { query: jest.fn().mockResolvedValue([{ present: true }]) },
  };
  const svc = { enqueueIfMissing: jest.fn().mockResolvedValue({ skipped: false }) };
  return { redis, orgRepo, runRepo, svc };
}

// ---------------------------------------------------------------------------
// BILL-6 clamp tests
// ---------------------------------------------------------------------------

describe('BillingExportCron — BILL-6 day clamp (unit)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('day-31 org fires on the 28th when cron runs on Feb-28 (non-leap year)', async () => {
    // Simulate cron running on 2025-02-28 (non-leap — Feb has 28 days).
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-02-28T00:30:00.000Z'));

    const { redis, orgRepo, runRepo, svc } = makeDeps([makeOrg(31)]);
    const cron = new BillingExportCron(redis as never, orgRepo as never, runRepo as never, svc as never);

    const result = await cron.run();

    // exportDay = min(31, 28) = 28, today = 28 → match → enqueueIfMissing called.
    expect(result.orgsTriggered).toBe(1);
    expect(svc.enqueueIfMissing).toHaveBeenCalledTimes(1);
  });

  it('day-31 org does NOT fire on Feb-27 (clamped 28 ≠ 27)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-02-27T00:30:00.000Z'));

    const { redis, orgRepo, runRepo, svc } = makeDeps([makeOrg(31)]);
    const cron = new BillingExportCron(redis as never, orgRepo as never, runRepo as never, svc as never);

    const result = await cron.run();

    // exportDay = min(31, 28) = 28 ≠ 27 → no match.
    expect(result.orgsTriggered).toBe(0);
    expect(svc.enqueueIfMissing).not.toHaveBeenCalled();
  });

  it('day-29 org fires on Feb-28 in a non-leap year (clamp 29→28 matches day 28)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-02-28T00:30:00.000Z'));

    const { redis, orgRepo, runRepo, svc } = makeDeps([makeOrg(29)]);
    const cron = new BillingExportCron(redis as never, orgRepo as never, runRepo as never, svc as never);

    const result = await cron.run();

    expect(result.orgsTriggered).toBe(1);
    expect(svc.enqueueIfMissing).toHaveBeenCalledTimes(1);
  });

  it('day-31 org fires on March-31 (31-day month, no clamping needed)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-03-31T00:30:00.000Z'));

    const { redis, orgRepo, runRepo, svc } = makeDeps([makeOrg(31)]);
    const cron = new BillingExportCron(redis as never, orgRepo as never, runRepo as never, svc as never);

    const result = await cron.run();

    // exportDay = min(31, 31) = 31 = today → match.
    expect(result.orgsTriggered).toBe(1);
    expect(svc.enqueueIfMissing).toHaveBeenCalledTimes(1);
  });

  it('day-31 org does NOT fire on March-30 (31 ≠ 30)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-03-30T00:30:00.000Z'));

    const { redis, orgRepo, runRepo, svc } = makeDeps([makeOrg(31)]);
    const cron = new BillingExportCron(redis as never, orgRepo as never, runRepo as never, svc as never);

    const result = await cron.run();

    // exportDay = min(31, 31) = 31 ≠ 30 → no match.
    expect(result.orgsTriggered).toBe(0);
    expect(svc.enqueueIfMissing).not.toHaveBeenCalled();
  });

  it('day-1 org is unaffected by clamping and fires on the 1st', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-02-01T00:30:00.000Z'));

    const { redis, orgRepo, runRepo, svc } = makeDeps([makeOrg(1)]);
    const cron = new BillingExportCron(redis as never, orgRepo as never, runRepo as never, svc as never);

    const result = await cron.run();

    expect(result.orgsTriggered).toBe(1);
    expect(svc.enqueueIfMissing).toHaveBeenCalledTimes(1);
  });

  it('skips when lease not acquired, skips zero-usage periods, isolates errors, and runs catch-up sweep', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-02-15T00:30:00.000Z'));

    // Lease not acquired
    const lost = makeDeps([makeOrg(15)]);
    lost.redis.set.mockResolvedValueOnce(null);
    expect(await new BillingExportCron(lost.redis as never, lost.orgRepo as never, lost.runRepo as never, lost.svc as never).run()).toEqual({ orgsTriggered: 0 });

    // Zero usage skipped on main loop, then catch-up enqueues past-day org and swallows catch-up error
    const deps = makeDeps([
      { id: 'org-zero', billingExportDayOfMonth: 15, isActive: true },
      { id: 'org-err', billingExportDayOfMonth: 15, isActive: true },
      { id: 'org-past', billingExportDayOfMonth: 5, isActive: true },
      { id: 'org-future', billingExportDayOfMonth: 25, isActive: true },
    ]);
    deps.runRepo.find.mockResolvedValue([]); // none have existing rows
    deps.runRepo.manager.query.mockImplementation(async () => [{ present: false }]);
    (deps.runRepo.manager as Record<string, unknown>).transaction = jest.fn(async (fn: (em: unknown) => Promise<unknown>) =>
      fn({ query: jest.fn().mockResolvedValue([]) }),
    );
    deps.svc.enqueueIfMissing
      .mockRejectedValueOnce(new Error('enqueue boom'))
      .mockResolvedValue({ skipped: false });

    const res = await new BillingExportCron(deps.redis as never, deps.orgRepo as never, deps.runRepo as never, deps.svc as never).run();
    expect(res.orgsTriggered).toBe(0);

    // Main loop error + catch-up success
    deps.runRepo.manager.query.mockImplementation(async () => [{ present: true }]);
    deps.svc.enqueueIfMissing.mockReset();
    deps.svc.enqueueIfMissing
      .mockRejectedValueOnce(new Error('org-zero boom'))
      .mockResolvedValue({ skipped: false });
    const res2 = await new BillingExportCron(deps.redis as never, deps.orgRepo as never, deps.runRepo as never, deps.svc as never).run();
    expect(res2.orgsTriggered).toBe(1);
  });
});
