import { Test, TestingModule } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { CreditBalanceCacheService } from './credit-balance-cache.service.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { startOfDayUTC, startOfIsoWeekUTC, startOfMonthUTC, startOfYearUTC } from '../../shared/period.helpers.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

describe('CreditBalanceCacheService (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let svc: CreditBalanceCacheService;
  let client: Redis;
  const orgId = '00000000-0000-0000-0000-000000000001';
  const now = new Date();
  const periodStarts = {
    day: startOfDayUTC(now),
    week: startOfIsoWeekUTC(now),
    month: startOfMonthUTC(now),
    year: startOfYearUTC(now),
  };

  beforeAll(async () => {
    infra = await acquireIntInfra();
    process.env.REDIS_URL = infra.redisUrl;
    module = await Test.createTestingModule({
      providers: [CreditBalanceCacheService, redisTestProvider()],
    }).compile();
    svc = module.get(CreditBalanceCacheService);
    client = module.get(REDIS_CLIENT);
    await module.init();
  });

  beforeEach(async () => {
    await svc.clearOrg(orgId);
  });

  afterAll(async () => {
    await client.quit();
    await module.close();
  });

  it('incrBy from missing keys equals the delta', async () => {
    await svc.incrBy(orgId, periodStarts, 100n);
    const result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBe(100n);
    expect(result.year).toBe(100n);
  });

  it('incrBy accumulates within the same period (bigint sum)', async () => {
    await svc.incrBy(orgId, periodStarts, 100n);
    await svc.incrBy(orgId, periodStarts, 50n);
    const result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBe(150n);
  });

  it('incrBy on a freshly-created key sets a TTL (no orphan no-expiry key)', async () => {
    await svc.incrBy(orgId, periodStarts, 100n);
    const dayKey = `crspent:${orgId}:day:${periodStarts.day.toISOString()}`;
    const ttl = await client.ttl(dayKey);
    // -1 = key exists with no expiry; -2 = key missing. Either is the bug.
    expect(ttl).toBeGreaterThan(0);
  });

  it('getSpentMicro returns null for every period when nothing has been recorded', async () => {
    const result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBeNull();
    expect(result.week).toBeNull();
    expect(result.month).toBeNull();
    expect(result.year).toBeNull();
  });

  it('setIfAbsent on a single period leaves the other periods cache-missing (per-period key isolation)', async () => {
    await svc.setIfAbsent(orgId, 'day', periodStarts.day, 250n, now);
    const result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBe(250n);
    expect(result.week).toBeNull();
    expect(result.month).toBeNull();
    expect(result.year).toBeNull();
  });

  it('spent-micro is isolated per org (one org increment does not affect another)', async () => {
    // Two DISTINCT orgs at the same period-start: each org's crspent: keys are
    // namespaced by orgId, so one org's increment must not touch the other's.
    const otherOrgId = '00000000-0000-0000-0000-000000000002';
    await svc.clearOrg(otherOrgId);
    await svc.incrBy(orgId, periodStarts, 100n);
    await svc.incrBy(otherOrgId, periodStarts, 999n);
    const mine = await svc.getSpentMicro(orgId, periodStarts);
    const theirs = await svc.getSpentMicro(otherOrgId, periodStarts);
    expect(mine.day).toBe(100n);
    expect(theirs.day).toBe(999n);
    await svc.clearOrg(otherOrgId);
  });

  it('spent-micro is isolated per period bucket — no cross-period bleed', async () => {
    // incrBy fans ONE delta across all four period buckets at once (mirrors the
    // budget cache), so a same-delta incrBy can never reveal a period-key
    // collision — both colliding buckets would show the identical value. To
    // genuinely prove day/week/month/year are independent keys, seed each with a
    // DISTINCT value and assert getSpentMicro maps each period type back to its
    // own bucket with no bleed.
    await svc.setIfAbsent(orgId, 'day', periodStarts.day, 111n, now);
    await svc.setIfAbsent(orgId, 'week', periodStarts.week, 222n, now);
    await svc.setIfAbsent(orgId, 'month', periodStarts.month, 333n, now);
    await svc.setIfAbsent(orgId, 'year', periodStarts.year, 444n, now);
    let result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBe(111n);
    expect(result.week).toBe(222n);
    expect(result.month).toBe(333n);
    expect(result.year).toBe(444n);

    // The increment path likewise touches each bucket on its own key: a single
    // incrBy raises every period by exactly the delta, independently — day picks
    // up the delta on top of 111n while week/month/year each keep their own base.
    await svc.incrBy(orgId, periodStarts, 500_000n);
    result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBe(500_111n);
    expect(result.week).toBe(500_222n);
    expect(result.month).toBe(500_333n);
    expect(result.year).toBe(500_444n);
  });

  // BOC-1 analogue: setIfAbsent (NX) must not overwrite a value already set by incrBy.
  it('setIfAbsent does not overwrite an existing value (NX semantics)', async () => {
    await svc.incrBy(orgId, periodStarts, 500n);
    await svc.setIfAbsent(orgId, 'day', periodStarts.day, 0n, now);
    const result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBe(500n);
  });

  it('setIfAbsent sets the value when the key is absent', async () => {
    await svc.setIfAbsent(orgId, 'day', periodStarts.day, 1234n, now);
    const result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBe(1234n);
  });

  // Flux D Task 7: the correction write the reconciler needs to close drift
  // — deliberately absent from A's original ship (setIfAbsent's own doc
  // comment flags this as "deferred to the Workstream D reconciler"). TOK-BUG-011
  // residual (G) made it compare-and-swap (see the CAS-rejection test below)
  // rather than a blind overwrite.
  it('setBalance overwrites an existing value when the CAS expectation matches (correction succeeds)', async () => {
    await svc.incrBy(orgId, periodStarts, 500n);
    const written = await svc.setBalance(orgId, 'day', periodStarts.day, '500', 42n, now);
    expect(written).toBe(true);
    const result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBe(42n);
  });

  it('setBalance sets a TTL on a freshly-created key (no orphan no-expiry key)', async () => {
    await svc.setBalance(orgId, 'day', periodStarts.day, null, 42n, now);
    const dayKey = `crspent:${orgId}:day:${periodStarts.day.toISOString()}`;
    const ttl = await client.ttl(dayKey);
    expect(ttl).toBeGreaterThan(0);
  });

  it('setBalance only touches the targeted period bucket (no cross-period bleed)', async () => {
    await svc.incrBy(orgId, periodStarts, 111n);
    await svc.setBalance(orgId, 'day', periodStarts.day, '111', 999n, now);
    const result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBe(999n);
    expect(result.week).toBe(111n);
    expect(result.month).toBe(111n);
    expect(result.year).toBe(111n);
  });

  // TOK-BUG-011 residual (G) — the CAS itself. Negative control: under the
  // OLD unconditional setBalance, this exact scenario would silently
  // overwrite the concurrent write and both assertions below would fail.
  it('setBalance is a no-op when the current value no longer matches the CAS expectation (concurrent write wins)', async () => {
    await svc.incrBy(orgId, periodStarts, 500n); // the "concurrent write" that must survive
    // Caller believed the value was still absent (e.g. read before the incrBy
    // above landed) and tries to correct it to 42 — the CAS must refuse.
    const written = await svc.setBalance(orgId, 'day', periodStarts.day, null, 42n, now);
    expect(written).toBe(false);
    const result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBe(500n); // untouched — the concurrent write was NOT clobbered
  });

  it('setBalance is a no-op when the caller expected a specific stale value that has since changed', async () => {
    await svc.incrBy(orgId, periodStarts, 100n);
    await svc.incrBy(orgId, periodStarts, 50n); // value is now 150, but caller still expects 100
    const written = await svc.setBalance(orgId, 'day', periodStarts.day, '100', 999n, now);
    expect(written).toBe(false);
    const result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBe(150n);
  });

  it('clearOrg removes the org crspent: keys', async () => {
    await svc.incrBy(orgId, periodStarts, 100n);
    await svc.clearOrg(orgId);
    const result = await svc.getSpentMicro(orgId, periodStarts);
    expect(result.day).toBeNull();
    expect(result.week).toBeNull();
    expect(result.month).toBeNull();
    expect(result.year).toBeNull();
  });
});
