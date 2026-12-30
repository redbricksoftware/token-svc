import { randomUUID } from 'node:crypto';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import type { Job } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-sdk/types';
import { ENTITIES } from '../../data-source.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CreditGrant } from '../../credit/entities/credit-grant.entity.js';
import { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import { CreditLedgerService } from '../../credit/services/credit-ledger.service.js';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { resolveBillingPeriod } from '../../shared/credit-period.helpers.js';
import { CreditPolicyService, type UpsertCreditPolicyInput } from '../../credit-policy/services/credit-policy.service.js';
import { CreditGateService } from '../../credit-policy/services/credit-gate.service.js';
import { PeriodCloseService } from '../../credit-policy/services/period-close.service.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import type { DeliverCreditAlertJob } from '../../jobs/job-payloads.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { CreditAlertState } from '../entities/credit-alert-state.entity.js';
import { CreditThresholdEvaluatorService } from './credit-threshold-evaluator.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';

jest.setTimeout(180_000);

describe('CreditThresholdEvaluatorService (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let ds: DataSource;
  let queue: Queue;
  let svc: CreditThresholdEvaluatorService;
  let policy: CreditPolicyService;
  let grant: CreditGrantService;
  let usageRepo: Repository<UsageEvent>;
  let stateRepo: Repository<CreditAlertState>;
  let modelId: string;
  let modelPriceId: string;
  let orgId: string;

  beforeAll(async () => {
    infra = await acquireIntInfra();
    process.env.REDIS_URL = infra.redisUrl;

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, synchronize: false }),
        TypeOrmModule.forFeature([Organization, OrgCreditPolicy, CreditGrant, UsageEvent, Model, ModelPrice, CreditAlertState, CreditReservation]),
        BullModule.forRoot({ connection: { url: infra.redisUrl, maxRetriesPerRequest: null } }),
        BullModule.registerQueue({ name: QUEUE_NAME }),
      ],
      providers: [
        CreditPolicyService,
        CreditLedgerService,
        CreditGateService,
        CreditGrantService,
        CreditThresholdEvaluatorService,
        PeriodCloseService,
        { provide: CreditPricingService, useValue: { currentOrNull: () => Promise.resolve(null) } },
        redisTestProvider(),
      ],
    }).compile();

    ds = module.get(DataSource);
    queue = module.get<Queue>(getQueueToken(QUEUE_NAME));
    svc = module.get(CreditThresholdEvaluatorService);
    policy = module.get(CreditPolicyService);
    grant = module.get(CreditGrantService);
    await module.init();
    usageRepo = ds.getRepository(UsageEvent);
    stateRepo = ds.getRepository(CreditAlertState);

    // usage_events has the full FK chain (org + model + model_price) — reuse the
    // migration-seeded anthropic/claude-opus-5-6 model+price (credit-gate.service.int-spec.ts pattern).
    const model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
    const modelPrice = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });
    modelId = model.id;
    modelPriceId = modelPrice.id;
  }, 120_000);

  afterAll(async () => {
    await queue.close();
    await module.close();
  });

  beforeEach(async () => {
    // credit_grants/usage_events/org_credit_policy/credit_alert_state all FK
    // organizations(id) — fresh org per test so balances/dedup state don't leak.
    const org = await seedOrganization(ds, { name: `credit-threshold-test-${randomUUID()}` });
    orgId = org.id;
    await queue.drain(true);
    await queue.clean(0, 1000, 'completed');
    await queue.clean(0, 1000, 'failed');
  });

  /** Minimal valid usage_events row (full FK chain) with a caller-supplied creditsChargedMicro. */
  function usageRow(creditsChargedMicro: bigint) {
    return usageRepo.create({
      orgId,
      billingOrgId: orgId,
      occurredAt: new Date(),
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

  async function stateRows(): Promise<string[]> {
    const rows = await stateRepo.find({ where: { orgId } });
    return rows.map((r) => r.thresholdKind).sort();
  }

  async function deliverJobs(): Promise<Array<Job<DeliverCreditAlertJob>>> {
    return (await queue.getJobs(['waiting', 'delayed', 'active', 'completed'])) as Array<Job<DeliverCreditAlertJob>>;
  }

  it('fires PCT_80 once when spend crosses 80% of (allotment + rollover), dedups on re-eval', async () => {
    await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, thresholdPercents: [80, 95] });
    const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    await grant.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd });
    await usageRepo.save(usageRow(82_000_000n)); // 82 credits = 82%

    await svc.evaluate({ orgId });
    expect(await stateRows()).toEqual(['PCT_80']);

    const jobs = await deliverJobs();
    const alertJobs = jobs.filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT);
    expect(alertJobs).toHaveLength(1);
    expect(alertJobs[0].name).toBe('deliver-credit-alert');
    expect(alertJobs[0].data).toEqual({
      orgId,
      periodKey,
      thresholdKind: 'PCT_80',
      type: 'CREDIT_THRESHOLD',
      spentCredits: '82',
      allotmentCredits: '100',
      percent: 80,
    });

    // Re-eval → no new row, no new job (dedup via credit_alert_state's PK).
    await svc.evaluate({ orgId });
    expect(await stateRepo.count({ where: { orgId } })).toBe(1);
    expect((await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT)).toHaveLength(1);
  });

  // the claim INSERT must persist the fire-time
  // snapshot that reconcileUndelivered() (see its own int-spec) later
  // replays — this is the write side of that fix.
  it('persists the fire-time spentCredits/allotmentCredits snapshot onto the claimed credit_alert_state row', async () => {
    await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, thresholdPercents: [80, 95] });
    const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    await grant.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd });
    await usageRepo.save(usageRow(82_000_000n)); // 82 credits = 82%

    await svc.evaluate({ orgId });

    const row = await stateRepo.findOneOrFail({ where: { orgId, periodKey, thresholdKind: 'PCT_80' } });
    expect(row.spentCredits).toBe(82n);
    expect(row.allotmentCredits).toBe(100n);
  });

  it('fires PCT_80, PCT_95, and CUTOFF together when balance hits 0', async () => {
    await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, thresholdPercents: [80, 95] });
    const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    await grant.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd });
    await usageRepo.save(usageRow(100_000_000n)); // 100 credits = 100%, balance exhausted

    await svc.evaluate({ orgId });
    expect(await stateRows()).toEqual(['CUTOFF', 'PCT_80', 'PCT_95']);

    const jobs = (await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT);
    expect(jobs).toHaveLength(3);
    const cutoff = jobs.find((j) => j.data.thresholdKind === 'CUTOFF')!;
    expect(cutoff.data.type).toBe('CREDIT_EXHAUSTED');
    expect(cutoff.data.percent).toBeUndefined();
  });

  it('denominator includes in-period rollover (allotment 100 + rollover 20 = 120; 96 spent = 80%)', async () => {
    await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, thresholdPercents: [80] });
    const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    await grant.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd });
    await grant.grant({ orgId, source: CreditGrantSourceENUM.ROLLOVER, amountCredits: 20n, periodKey, expiresAt: periodEnd });
    await usageRepo.save(usageRow(96_000_000n)); // 96/120 = 80%

    await svc.evaluate({ orgId });
    expect(await stateRows()).toEqual(['PCT_80']);
    // Not yet at cutoff: grantedCredits (100+20 live grants) - spent (96) = 24 > 0.
    expect((await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT)).toHaveLength(1);
  });

  it('POSTPAID: OVERAGE_CAP fires with CREDIT_OVERAGE_CAP once spend reaches the overage cap, alongside CUTOFF and both percent thresholds', async () => {
    await policy.upsert(orgId, {
      billingMode: BillingModeENUM.POSTPAID,
      billingPeriod: CreditBillingPeriodENUM.MONTHLY,
      allotmentCredits: 100n,
      overageCapCredits: 20n,
      thresholdPercents: [80, 95],
    });
    const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    await grant.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd });
    await usageRepo.save(usageRow(125_000_000n)); // 125 credits: past allotment (100) AND past the 120 effective limit

    await svc.evaluate({ orgId });
    expect(await stateRows()).toEqual(['CUTOFF', 'OVERAGE_CAP', 'PCT_80', 'PCT_95']);

    const jobs = (await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT);
    const overageJob = jobs.find((j) => j.data.thresholdKind === 'OVERAGE_CAP')!;
    expect(overageJob.data.type).toBe('CREDIT_OVERAGE_CAP');
    expect(overageJob.data.spentCredits).toBe('125');
    expect(overageJob.data.allotmentCredits).toBe('100');
    expect(overageJob.data.percent).toBeUndefined();

    const cutoffJob = jobs.find((j) => j.data.thresholdKind === 'CUTOFF')!;
    expect(cutoffJob.data.type).toBe('CREDIT_EXHAUSTED');
  });

  // CUTOFF says that usage stops. It must not be sent to an org whose usage goes on as billed overage.
  describe('when the credits are used up', () => {
    const { PREPAID, POSTPAID } = BillingModeENUM;

    it.each<[string, UpsertCreditPolicyInput, number, string[]]>([
      ['prepaid: stopped', { billingMode: PREPAID }, 110, ['CUTOFF']],
      ['postpaid without a cap: goes on', { billingMode: POSTPAID, overageCapCredits: null }, 110, ['OVERAGE_STARTED']],
      ['postpaid under its cap: goes on', { billingMode: POSTPAID, overageCapCredits: 20n }, 110, ['OVERAGE_STARTED']],
      ['postpaid at its cap: stopped', { billingMode: POSTPAID, overageCapCredits: 20n }, 120, ['CUTOFF', 'OVERAGE_CAP']],
      ['postpaid with a cap of 0: stopped', { billingMode: POSTPAID, overageCapCredits: 0n }, 100, ['CUTOFF', 'OVERAGE_CAP']],
      ['postpaid without a cap, held up by its daily cap: overage began all the same', { billingMode: POSTPAID, overageCapCredits: null, dailyCutoffCredits: 105n }, 110, ['OVERAGE_STARTED']],
      ['postpaid under its cap, held up by its daily cap: the overage cap is not reached', { billingMode: POSTPAID, overageCapCredits: 20n, dailyCutoffCredits: 105n }, 110, ['OVERAGE_STARTED']],
      ['postpaid with credits left, held up by its daily cap', { billingMode: POSTPAID, overageCapCredits: 20n, dailyCutoffCredits: 50n }, 60, []],
      ['credits left', { billingMode: POSTPAID, overageCapCredits: null }, 99, []],
    ])('%s', async (_name, terms, spent, kinds) => {
      await policy.upsert(orgId, { billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, thresholdPercents: [], ...terms });
      const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
      await grant.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd });
      await usageRepo.save(usageRow(BigInt(spent) * 1_000_000n));

      await svc.evaluate({ orgId });
      expect((await stateRows()).filter((kind) => !kind.startsWith('DAILY_CUTOFF_'))).toEqual(kinds);
      // A daily cap that holds it up has an alert of its own.
      expect((await stateRows()).some((kind) => kind.startsWith('DAILY_CUTOFF_'))).toBe('dailyCutoffCredits' in terms);
      const jobs = (await deliverJobs()).filter((j) => j.data.thresholdKind === 'OVERAGE_STARTED');
      expect(jobs.map((j) => j.data.type)).toEqual(kinds.includes('OVERAGE_STARTED') ? ['CREDIT_OVERAGE_STARTED'] : []);
    });

    // A hold may be given back, and each message goes out once in a period.
    it.each<[string, UpsertCreditPolicyInput, string[]]>([
      ['prepaid', { billingMode: PREPAID }, ['CUTOFF']],
      ['postpaid without a cap', { billingMode: POSTPAID, overageCapCredits: null }, ['OVERAGE_STARTED']],
      ['postpaid with a cap of 0', { billingMode: POSTPAID, overageCapCredits: 0n }, ['CUTOFF', 'OVERAGE_CAP']],
    ])('%s: credits on hold are not used up yet', async (_name, terms, kinds) => {
      await policy.upsert(orgId, { billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, thresholdPercents: [], ...terms });
      const { periodKey, periodStart, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
      await grant.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd });
      await usageRepo.save(usageRow(40_000_000n));
      const holds = ds.getRepository(CreditReservation);
      const hold = await holds.save(holds.create({ orgId, amountCreditsMicro: 60_000_000n, status: 'held', periodStart, periodEnd, expiresAt: new Date(Date.now() + 600_000) }));
      await svc.evaluate({ orgId });
      expect(await stateRows()).toEqual([]);

      await holds.update({ id: hold.id }, { status: 'consumed' });
      await usageRepo.save(usageRow(60_000_000n));
      await svc.evaluate({ orgId });
      expect(await stateRows()).toEqual(kinds);
    });

    it('an org without a credit limit is told neither', async () => {
      await policy.upsert(orgId, { billingMode: POSTPAID, allotmentCredits: 100n, thresholdPercents: [] });
      await policy.setMetering(orgId, false, 'pilot', 'key-1');
      await usageRepo.save(usageRow(110_000_000n));
      await svc.evaluate({ orgId });
      expect(await stateRows()).toEqual([]);
    });
  });

  it('no-op for an org with no policy row and no grants (default allotmentCredits=0)', async () => {
    await svc.evaluate({ orgId });
    expect(await stateRepo.count({ where: { orgId } })).toBe(0);
    expect((await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT)).toHaveLength(0);
  });

  it('below every threshold: no rows, no jobs', async () => {
    await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, thresholdPercents: [80, 95] });
    const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    await grant.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd });
    await usageRepo.save(usageRow(50_000_000n)); // 50%, below the lowest configured threshold

    await svc.evaluate({ orgId });
    expect(await stateRows()).toEqual([]);
    expect((await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT)).toHaveLength(0);
  });
});
