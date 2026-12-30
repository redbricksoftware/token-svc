import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { DataSource, type Repository } from 'typeorm';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { CreditBalanceCacheService } from '../../credit/services/credit-balance-cache.service.js';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { startOfMonthUTC } from '../../shared/period.helpers.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CreditReconcilerService } from './credit-reconciler.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';

jest.setTimeout(180_000);

describe('CreditReconcilerService (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let ds: DataSource;
  let redisClient: Redis;
  let service: CreditReconcilerService;
  let cache: CreditBalanceCacheService;
  let usageRepo: Repository<UsageEvent>;
  let modelId: string;
  let modelPriceId: string;
  let orgId: string;

  const monthStart = startOfMonthUTC(new Date());

  function crKey(o: string, periodType: string, periodStart: Date): string {
    return `crspent:${o}:${periodType}:${periodStart.toISOString()}`;
  }

  beforeAll(async () => {
    infra = await acquireIntInfra();

    ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
    await ds.initialize();
    await ds.runMigrations();

    redisClient = new Redis(infra.redisUrl, { maxRetriesPerRequest: null });
    cache = new CreditBalanceCacheService(redisClient);
    usageRepo = ds.getRepository(UsageEvent);

    service = new CreditReconcilerService(redisClient, usageRepo, cache);

    // usage_events has the full FK chain (org + model + model_price) — reuse
    // the migration-seeded anthropic/claude-opus-5-6 model+price, same
    // pattern as credit-gate.service.int-spec.ts.
    const model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
    const modelPrice = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });
    modelId = model.id;
    modelPriceId = modelPrice.id;
  }, 120_000);

  afterAll(async () => {
    await redisClient?.quit();
    await ds?.destroy();
  });

  beforeEach(async () => {
    // usage_events.org_id FK organizations(id) — seed a
    // fresh org per test so spend doesn't leak across tests. flushdb also
    // clears any stale cron-leader:credit-reconciler lease key.
    const org = await seedOrganization(ds, { name: `credit-recon-test-${randomUUID()}` });
    orgId = org.id;
    await redisClient.flushdb();
  });

  /** Minimal valid usage_events row (full FK chain) with a caller-supplied occurredAt/creditsChargedMicro. */
  function usageRow(forOrgId: string, occurredAt: Date, creditsChargedMicro: bigint) {
    return usageRepo.create({
      orgId: forOrgId,
      billingOrgId: forOrgId,
      occurredAt,
      name: 'agent',
      description: null,
      modelId,
      modelPriceId,
      inputTokens: 100n,
      outputTokens: 50n,
      cacheWriteTokens: 0n,
      cacheReadTokens: 0n,
      costCents: 10n,
      idempotencyKey: null,
      metadata: null,
      creditsChargedMicro,
      billable: true,
    });
  }

  it('happy path: drift between redis (999) and DB truth (usage_events sum) is corrected', async () => {
    await usageRepo.save(usageRow(orgId, new Date(), 40_000_000n));
    const key = crKey(orgId, 'month', monthStart);
    await redisClient.set(key, '999');

    const result = await service.run();

    expect(result.scanned).toBeGreaterThanOrEqual(1);
    expect(result.corrected).toBe(1);
    expect(await redisClient.get(key)).toBe('40000000');
  });

  it('no drift: cached value already matches DB truth -> corrected: 0', async () => {
    await usageRepo.save(usageRow(orgId, new Date(), 40_000_000n));
    await cache.setBalance(orgId, 'month', monthStart, null, 40_000_000n);

    const result = await service.run();

    expect(result.scanned).toBeGreaterThanOrEqual(1);
    expect(result.corrected).toBe(0);
    expect(await redisClient.get(crKey(orgId, 'month', monthStart))).toBe('40000000');
  });

  it('no DB rows at all, redis non-zero -> overwritten to 0', async () => {
    const key = crKey(orgId, 'month', monthStart);
    await redisClient.set(key, '100');

    const result = await service.run();

    expect(result.scanned).toBeGreaterThanOrEqual(1);
    expect(result.corrected).toBe(1);
    expect(await redisClient.get(key)).toBe('0');
  });

  it('spend from a PRIOR period is excluded from the current-period bucket', async () => {
    await usageRepo.save(usageRow(orgId, new Date('2020-01-15T00:00:00.000Z'), 90_000_000n));
    const key = crKey(orgId, 'month', monthStart);
    await redisClient.set(key, '999');

    const result = await service.run();

    expect(result.corrected).toBe(1);
    expect(await redisClient.get(key)).toBe('0');
  });

  it('a concurrent incrBy landing between the scan and the correction write is NOT lost', async () => {
    await usageRepo.save(usageRow(orgId, new Date(), 40_000_000n));
    const key = crKey(orgId, 'month', monthStart);
    await redisClient.set(key, '1000'); // stale cached value the reconciler will scan

    const realSetBalance = cache.setBalance.bind(cache);
    const setBalanceSpy = jest.spyOn(cache, 'setBalance').mockImplementationOnce(async (...args) => {
      // The concurrent write: another request records 5_000_000 more credits
      // for this org/period, landing strictly between the reconciler's read
      // (captured as its CAS expectation before this mock runs) and its write.
      await redisClient.incrby(key, 5_000_000);
      return realSetBalance(...args);
    });

    const result = await service.run();

    // The reconciler's own truth computation (40_000_000, computed from
    // BEFORE the concurrent write) lost the CAS race against the fresher
    // cached value — it must NOT have overwritten the concurrent increment.
    expect(result.corrected).toBe(0);
    expect(await redisClient.get(key)).toBe('5001000'); // 1000 + 5_000_000, NOT 40_000_000
    setBalanceSpy.mockRestore();
  });

  it('two orgs sharing the same period window are reconciled independently', async () => {
    const orgA = orgId;
    const orgB = (await seedOrganization(ds, { name: `credit-recon-test-b-${randomUUID()}` })).id;
    await usageRepo.save(usageRow(orgA, new Date(), 10_000_000n));
    await usageRepo.save(usageRow(orgB, new Date(), 20_000_000n));
    const keyA = crKey(orgA, 'month', monthStart);
    const keyB = crKey(orgB, 'month', monthStart);
    await redisClient.set(keyA, '999');
    await redisClient.set(keyB, '999');

    const result = await service.run();

    expect(result.corrected).toBe(2);
    expect(await redisClient.get(keyA)).toBe('10000000');
    expect(await redisClient.get(keyB)).toBe('20000000');
  });
});
