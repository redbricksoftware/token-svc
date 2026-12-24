import { randomUUID } from 'node:crypto';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import type { Job } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { NotificationTypeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/notificationType.enum';
import { PlanKeyENUM } from '@redbricksoftware/token-svc-shared-dto/enums/planKey.enum';
import { SubscriptionStatusENUM } from '@redbricksoftware/token-svc-shared-dto/enums/subscriptionStatus.enum';
import { ENTITIES } from '../../data-source.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CreditGrant } from '../../credit/entities/credit-grant.entity.js';
import { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import { FlowComputeEvent } from '../../credit/entities/flow-compute-event.entity.js';
import { OrgSubscription } from '../../billing/entities/org-subscription.entity.js';
import { FlowComputeService } from '../../credit/services/flow-compute.service.js';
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
  let orgSubRepo: Repository<OrgSubscription>;
  let modelId: string;
  let modelPriceId: string;
  let orgId: string;

  beforeAll(async () => {
    infra = await acquireIntInfra();
    process.env.REDIS_URL = infra.redisUrl;

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, synchronize: false }),
        TypeOrmModule.forFeature([Organization, OrgCreditPolicy, CreditGrant, UsageEvent, FlowComputeEvent, Model, ModelPrice, CreditAlertState, OrgSubscription, CreditReservation]),
        BullModule.forRoot({ connection: { url: infra.redisUrl, maxRetriesPerRequest: null } }),
        BullModule.registerQueue({ name: QUEUE_NAME }),
      ],
      // Flux D Task 16: CreditThresholdEvaluatorService now depends on
      // REDIS_CLIENT (cron-lease reconcile sweep) — supply the test provider.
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
    orgSubRepo = ds.getRepository(OrgSubscription);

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
    const orgRepo = ds.getRepository(Organization);
    const org = await orgRepo.save(orgRepo.create({ name: `credit-threshold-test-${randomUUID()}` }));
    orgId = org.id;
    await queue.drain(true);
    await queue.clean(0, 1000, 'completed');
    await queue.clean(0, 1000, 'failed');
  });

  /** Minimal valid usage_events row (full FK chain) with a caller-supplied creditsChargedMicro. */
  function usageRow(creditsChargedMicro: bigint) {
    return usageRepo.create({
      orgId,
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
      type: NotificationTypeENUM.CREDIT_THRESHOLD,
      spentCredits: '82',
      allotmentCredits: '100',
      percent: 80,
    });

    // Re-eval → no new row, no new job (dedup via credit_alert_state's PK).
    await svc.evaluate({ orgId });
    expect(await stateRepo.count({ where: { orgId } })).toBe(1);
    expect((await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT)).toHaveLength(1);
  });

  // TOK-BUG-011 residual: the claim INSERT must persist the fire-time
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
    expect(cutoff.data.type).toBe(NotificationTypeENUM.CREDIT_CUTOFF);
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

  it('POSTPAID: OVERAGE_CAP fires with NotificationTypeENUM.CREDIT_OVERAGE once spend reaches the overage cap, alongside CUTOFF and both percent thresholds', async () => {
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
    expect(overageJob.data.type).toBe(NotificationTypeENUM.CREDIT_OVERAGE);
    expect(overageJob.data.spentCredits).toBe('125');
    expect(overageJob.data.allotmentCredits).toBe('100');
    expect(overageJob.data.percent).toBeUndefined();

    const cutoffJob = jobs.find((j) => j.data.thresholdKind === 'CUTOFF')!;
    expect(cutoffJob.data.type).toBe(NotificationTypeENUM.CREDIT_CUTOFF);
  });

  // CUTOFF says that usage stops. It must not be sent to an org whose usage goes on as billed overage.
  describe('when the credits are used up', () => {
    const { PREPAID, POSTPAID } = BillingModeENUM;
    const trial = { planKey: PlanKeyENUM.TEAM, status: SubscriptionStatusENUM.TRIALING, stripeSubscriptionId: 'sub_1', trialEndsAt: new Date(Date.now() + 86_400_000) };
    const canceled = { planKey: PlanKeyENUM.TEAM, status: SubscriptionStatusENUM.CANCELED, currentPeriodEnd: new Date(Date.now() - 86_400_000) };

    it.each<[string, UpsertCreditPolicyInput, Partial<OrgSubscription> | null, number, string[]]>([
      ['prepaid: stopped', { billingMode: PREPAID }, null, 110, ['CUTOFF']],
      ['postpaid without a cap: goes on', { billingMode: POSTPAID, overageCapCredits: null }, null, 110, ['OVERAGE_STARTED']],
      ['postpaid under its cap: goes on', { billingMode: POSTPAID, overageCapCredits: 20n }, null, 110, ['OVERAGE_STARTED']],
      ['postpaid at its cap: stopped', { billingMode: POSTPAID, overageCapCredits: 20n }, null, 120, ['CUTOFF', 'OVERAGE_CAP']],
      ['postpaid with a cap of 0: stopped', { billingMode: POSTPAID, overageCapCredits: 0n }, null, 100, ['CUTOFF', 'OVERAGE_CAP']],
      ['postpaid without a cap, on a trial: stopped', { billingMode: POSTPAID, overageCapCredits: null }, trial, 110, ['CUTOFF']],
      ['postpaid without a cap, held up by its daily cap: overage began all the same', { billingMode: POSTPAID, overageCapCredits: null, dailyCutoffCredits: 105n }, null, 110, ['OVERAGE_STARTED']],
      ['postpaid under its cap, held up by its daily cap: the overage cap is not reached', { billingMode: POSTPAID, overageCapCredits: 20n, dailyCutoffCredits: 105n }, null, 110, ['OVERAGE_STARTED']],
      ['postpaid with credits left, held up by its daily cap', { billingMode: POSTPAID, overageCapCredits: 20n, dailyCutoffCredits: 50n }, null, 60, []],
      ['postpaid without a cap, subscription ended: stopped, but not by credits', { billingMode: POSTPAID, overageCapCredits: null }, canceled, 110, []],
      ['credits left', { billingMode: POSTPAID, overageCapCredits: null }, null, 99, []],
    ])('%s', async (_name, terms, sub, spent, kinds) => {
      await policy.upsert(orgId, { billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, thresholdPercents: [], ...terms });
      const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
      await grant.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd });
      if (sub) await orgSubRepo.save(orgSubRepo.create({ organizationId: orgId, cancelAtPeriodEnd: false, ...sub }));
      await usageRepo.save(usageRow(BigInt(spent) * 1_000_000n));

      await svc.evaluate({ orgId });
      expect(await stateRows()).toEqual(kinds);
      const jobs = (await deliverJobs()).filter((j) => j.data.thresholdKind === 'OVERAGE_STARTED');
      expect(jobs.map((j) => j.data.type)).toEqual(kinds.includes('OVERAGE_STARTED') ? [NotificationTypeENUM.CREDIT_OVERAGE] : []);
    });

    // A hold may be given back, and each message goes out once in a period.
    it.each<[string, UpsertCreditPolicyInput, string[]]>([
      ['prepaid', { billingMode: PREPAID }, ['CUTOFF']],
      ['postpaid without a cap', { billingMode: POSTPAID, overageCapCredits: null }, ['OVERAGE_STARTED']],
      ['postpaid with a cap of 0', { billingMode: POSTPAID, overageCapCredits: 0n }, ['CUTOFF', 'OVERAGE_CAP']],
    ])('%s: credits on hold are not used up yet (001-04)', async (_name, terms, kinds) => {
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

  // F2 review Finding 3 (2026-07-11): `verdict.canProceed` is now also false
  // for a BILLING block (subscription CANCELED past currentPeriodEnd or
  // SUSPENDED) — spend well under the overage cap must NOT fire a false
  // CREDIT_OVERAGE alert just because the org happens to be billing-blocked
  // at evaluation time. Without the `blockedBy === 'CREDITS'` guard this test
  // fails (spuriously fires OVERAGE_CAP).
  it('POSTPAID BILLING-blocked (subscription CANCELED past currentPeriodEnd), spend under the overage cap: no false OVERAGE_CAP fire', async () => {
    await policy.upsert(orgId, { billingMode: BillingModeENUM.POSTPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, overageCapCredits: 20n, thresholdPercents: [80, 95] });
    const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    await grant.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd });
    await usageRepo.save(usageRow(50_000_000n)); // 50 spent: well under allotment (100) AND under every threshold
    await orgSubRepo.save(
      orgSubRepo.create({
        organizationId: orgId,
        planKey: PlanKeyENUM.TEAM,
        status: SubscriptionStatusENUM.CANCELED,
        currentPeriodEnd: new Date(Date.now() - 24 * 60 * 60 * 1000), // yesterday -> past currentPeriodEnd -> billingSpendBlocked=true
        cancelAtPeriodEnd: false,
      }),
    );

    await svc.evaluate({ orgId });
    // canProceed=false (BILLING-blocked) but blockedBy='BILLING', not 'CREDITS'
    // — no PCT/CUTOFF (spend is only 50% and remainingCredits=50>0) and no
    // OVERAGE_CAP (blocked-for-billing, not blocked-for-credits).
    expect(await stateRows()).toEqual([]);
    expect((await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT)).toHaveLength(0);
  });

  it('an org that only spends on flow compute gets PCT_80 and CUTOFF (001-03)', async () => {
    await policy.upsert(orgId, { allotmentCredits: 10n });
    const flowCompute = new FlowComputeService(ds.getRepository(FlowComputeEvent), { incrBy: () => Promise.resolve() } as never, queue);

    await flowCompute.record({ orgId, flowRunId: randomUUID(), durationMs: 10 * 300_000, occurredAt: new Date() });
    const evaluation = async (): Promise<unknown> => (await queue.getJobs(['waiting'])).find((j) => j.name === (JOB_NAMES.EVALUATE_CREDIT_THRESHOLDS as string))?.data;
    for (let i = 0; i < 50 && !(await evaluation()); i++) await new Promise((r) => setTimeout(r, 20));
    expect(await evaluation()).toEqual({ orgId });

    await svc.evaluate({ orgId });
    expect((await stateRepo.find({ where: { orgId } })).map((r) => r.thresholdKind)).toEqual(expect.arrayContaining(['PCT_80', 'CUTOFF']));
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
