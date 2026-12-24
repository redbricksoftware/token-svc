/**
 * Integration tests for PeriodCloseCron — the daily 00:45 UTC leader-elected
 * cron that closes each org's just-ended credit billing period (Flux D Task
 * 13). Mirrors credit-reconciler.service.int-spec.ts's raw DataSource + raw
 * ioredis harness (no NestJS TestingModule — PeriodCloseCron has no BullMQ
 * dependency, unlike BillingExportCron).
 *
 * The @Cron decorator is NOT activated in tests (no ScheduleModule import).
 * Each scenario calls `cron.run(todayOverride)` explicitly — run() accepts an
 * optional todayOverride for exactly this reason (TOKSVC-TEST-005 precedent).
 *
 * closeThrough itself is idempotent (Task 12, verified exhaustively in
 * period-close.service.int-spec.ts) — what THIS suite verifies is the cron's
 * own resilience: leader lease, per-org try/catch (BILL-13 precedent), and
 * "orgs with a policy row" scoping.
 *
 * beforeEach TRUNCATEs every org-scoped table this suite touches (unlike
 * period-close.service.int-spec.ts, which targets one orgId directly and
 * never needs isolation from other tests' rows) — PeriodCloseCron enumerates
 * ALL org_credit_policy rows, so a prior test's org left in the table would
 * silently inflate this test's `orgsClosed` count.
 */
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { DataSource, type Repository } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { CreditOverageStatusENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditOverageStatus.enum';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CreditPricing } from '../../credit/entities/credit-pricing.entity.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { CreditGrant } from '../../credit/entities/credit-grant.entity.js';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { OrgSubscription } from '../../billing/entities/org-subscription.entity.js';
import { CreditOverage } from '../entities/credit-overage.entity.js';
import { CreditPolicyService } from '../services/credit-policy.service.js';
import { PeriodCloseService, type PeriodCloseResult } from '../services/period-close.service.js';
import { PeriodCloseCron } from './period-close-cron.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

describe('PeriodCloseCron (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let ds: DataSource;
  let redisClient: Redis;
  let cron: PeriodCloseCron;
  let periodClose: PeriodCloseService;
  let policySvc: CreditPolicyService;
  let orgRepo: Repository<Organization>;
  let policyRepo: Repository<OrgCreditPolicy>;
  let grantRepo: Repository<CreditGrant>;
  let usageRepo: Repository<UsageEvent>;
  let overageRepo: Repository<CreditOverage>;
  let modelId: string;
  let modelPriceId: string;
  let orgId: string;

  beforeAll(async () => {
    infra = await acquireIntInfra();

    ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
    await ds.initialize();
    await ds.runMigrations();

    redisClient = new Redis(infra.redisUrl, { maxRetriesPerRequest: null });

    orgRepo = ds.getRepository(Organization);
    policyRepo = ds.getRepository(OrgCreditPolicy);
    grantRepo = ds.getRepository(CreditGrant);
    usageRepo = ds.getRepository(UsageEvent);
    overageRepo = ds.getRepository(CreditOverage);
    const orgSubRepo = ds.getRepository(OrgSubscription);

    policySvc = new CreditPolicyService(policyRepo);
    const grantSvc = new CreditGrantService(grantRepo);
    periodClose = new PeriodCloseService(ds, policySvc, grantSvc, new CreditPricingService(ds.getRepository(CreditPricing)), orgSubRepo);
    cron = new PeriodCloseCron(redisClient, policyRepo, periodClose);

    // usage_events has the full FK chain (org + model + model_price) — reuse
    // the migration-seeded anthropic/claude-opus-5-6 model+price, same
    // pattern as credit-gate.service.int-spec.ts / period-close.service.int-spec.ts.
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
    // PeriodCloseCron enumerates ALL org_credit_policy rows, so (unlike
    // period-close.service.int-spec.ts, which targets one orgId directly)
    // a prior test's org left in the table would silently inflate this
    // test's orgsClosed count — truncate every org-scoped table first.
    await ds.query(`TRUNCATE org_credit_policy, credit_grants, usage_events, flow_compute_events, credit_overage RESTART IDENTITY CASCADE`);
    await ds.query(`DELETE FROM organizations`);
    await redisClient.flushdb();

    const org = await orgRepo.save(orgRepo.create({ name: `period-close-cron-test-${randomUUID()}` }));
    orgId = org.id;
  });

  /** Billing terms count from when they were first written; put that before the periods these tests close. */
  async function backdateTerms(id: string): Promise<void> {
    await ds.query(`UPDATE org_credit_policy SET billing_terms_set_at = '2026-07-01' WHERE org_id = $1`, [id]);
  }

  /** Minimal valid usage_events row (full FK chain) with a caller-supplied occurredAt/creditsChargedMicro. */
  function usageRow(forOrgId: string, occurredAt: Date, creditsChargedMicro: bigint) {
    return usageRepo.create({
      orgId: forOrgId,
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

  /** Seeds a MONTHLY POSTPAID org whose July period is fully closable (allotment 100, spent 130 -> overage 30). */
  async function seedJulyOrg(forOrgId: string): Promise<void> {
    await policySvc.upsert(forOrgId, { billingMode: BillingModeENUM.POSTPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, overageCapCredits: 50n });
    await backdateTerms(forOrgId);
    await grantRepo.save(grantRepo.create({ orgId: forOrgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey: '2026-07', expiresAt: new Date('2026-08-01') }));
    await usageRepo.save(usageRow(forOrgId, new Date('2026-07-10'), 130_000_000n)); // spent 130, available 100 -> overage 30
  }

  // Mid-August: July has fully ended regardless of which day within August the cron fires.
  const midAugust = new Date('2026-08-15T00:45:00.000Z');

  it('closes the just-ended MONTHLY period exactly once: next allotment + overage produced', async () => {
    await seedJulyOrg(orgId);

    const result = await cron.run(midAugust);
    expect(result.orgsClosed).toBe(1);

    const nextAllotment = await grantRepo.find({ where: { orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, periodKey: '2026-08' } });
    expect(nextAllotment).toHaveLength(1);

    const ov = await overageRepo.findOneByOrFail({ orgId, periodKey: '2026-07' });
    expect(ov.overageCredits).toBe(30n);
    expect(ov.status).toBe(CreditOverageStatusENUM.PENDING);
  });

  it('is idempotent: a second run (lease cleared) does not double-grant or duplicate overage', async () => {
    await seedJulyOrg(orgId);

    await cron.run(midAugust);
    await redisClient.del('cron-leader:period-close-cron');
    const result2 = await cron.run(midAugust);

    expect(result2.orgsClosed).toBe(1); // closeThrough runs again and finds nothing left to close

    const nextAllotment = await grantRepo.find({ where: { orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, periodKey: '2026-08' } });
    expect(nextAllotment).toHaveLength(1);

    const ov = await overageRepo.find({ where: { orgId, periodKey: '2026-07' } });
    expect(ov).toHaveLength(1);
  });

  it('leader lease: skips the run entirely when another pod already holds the lease', async () => {
    await seedJulyOrg(orgId);
    await redisClient.set('cron-leader:period-close-cron', '1', 'PX', 2 * 60 * 60 * 1000, 'NX');

    const result = await cron.run(midAugust);
    expect(result.orgsClosed).toBe(0);

    const nextAllotment = await grantRepo.find({ where: { orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, periodKey: '2026-08' } });
    expect(nextAllotment).toHaveLength(0);
  });

  it('BILL-13 precedent: one bad org does not abort processing of other orgs', async () => {
    // Org A: valid, will close successfully.
    await seedJulyOrg(orgId);

    // Org B: also has a policy row, but closeThrough throws for it.
    const orgB = await orgRepo.save(orgRepo.create({ name: `period-close-cron-test-b-${randomUUID()}` }));
    await policySvc.upsert(orgB.id, { billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n });
    await backdateTerms(orgB.id);

    // strictBindCallApply is off repo-wide (tsconfig.json), so `.bind()` alone resolves to
    // `(...args: any[]) => any` — assert the known signature explicitly to avoid an unsafe assignment.
    const original = periodClose.closeThrough.bind(periodClose) as (orgId: string, now?: Date) => Promise<PeriodCloseResult[]>;
    const spy = jest.spyOn(periodClose, 'closeThrough').mockImplementation(async (id: string, now?: Date): Promise<PeriodCloseResult[]> => {
      if (id === orgB.id) throw new Error('simulated closeThrough failure for Org B');
      return await original(id, now);
    });

    try {
      const result = await cron.run(midAugust);
      expect(result.orgsClosed).toBe(1); // only Org A succeeded

      const nextAllotment = await grantRepo.find({ where: { orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, periodKey: '2026-08' } });
      expect(nextAllotment).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('skips orgs with neither a credit policy nor a grant', async () => {
    // beforeEach only creates the bare org — no org_credit_policy row for it.
    const result = await cron.run(midAugust);
    expect(result.orgsClosed).toBe(0);
  });

  it('covers an org that has a top-up but no policy: what it spent is drawn down', async () => {
    const topUp = await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.TOP_UP, amountCredits: 50n, grantedAt: new Date('2026-07-05'), expiresAt: null, periodKey: null }));
    await usageRepo.save(usageRow(orgId, new Date('2026-07-10'), 20_000_000n));

    expect((await cron.run(midAugust)).orgsClosed).toBe(1);

    const draws: Array<{ credits: string }> = await ds.query(`SELECT credits FROM credit_grant_draws WHERE grant_id = $1`, [topUp.id]);
    expect(draws).toEqual([{ credits: '20' }]);
  });

  it('QUARTERLY: resolves the closing quarter correctly when run well into the next quarter', async () => {
    await policySvc.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.QUARTERLY, allotmentCredits: 100n, rolloverPercent: 50 });
    await backdateTerms(orgId);
    await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey: '2026-Q3', expiresAt: new Date('2026-10-01') }));
    await usageRepo.save(usageRow(orgId, new Date('2026-07-10'), 40_000_000n)); // unused 60, cap 50 -> rolled 50

    // Run 20 days into Q4 (not the 1st) — Q3 must still be identified as the closing period.
    const result = await cron.run(new Date('2026-11-20T00:45:00.000Z'));
    expect(result.orgsClosed).toBe(1);

    const rollovers = await grantRepo.find({ where: { orgId, source: CreditGrantSourceENUM.ROLLOVER, periodKey: '2026-Q4' } });
    expect(rollovers).toHaveLength(1);
    expect(rollovers[0].amountCredits).toBe(50n);
  });
});
