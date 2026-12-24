import { randomUUID } from 'node:crypto';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue, Worker } from 'bullmq';
import type { Job } from 'bullmq';
import { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { NotificationTypeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/notificationType.enum';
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
import { CreditLedgerService } from '../../credit/services/credit-ledger.service.js';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { resolveBillingPeriod } from '../../shared/credit-period.helpers.js';
import { CreditPolicyService } from '../../credit-policy/services/credit-policy.service.js';
import { CreditGateService } from '../../credit-policy/services/credit-gate.service.js';
import { PeriodCloseService } from '../../credit-policy/services/period-close.service.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import type { DeliverCreditAlertJob } from '../../jobs/job-payloads.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { CreditAlertState } from '../entities/credit-alert-state.entity.js';
import { CreditThresholdEvaluatorService } from './credit-threshold-evaluator.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

/**
 * Flux D Task 16 — leader-elected reconcile cron that re-enqueues
 * DELIVER_CREDIT_ALERT for any credit_alert_state row whose delivered_at is
 * still NULL (the webhook leg of CreditAlertDeliveryService.deliver(), Task
 * 22, never closed it out). Mirrors ThresholdEvaluatorService's
 * reconcileUndeliveredCron/reconcileUndelivered (TOKSVC-BUG-014,
 * TOKSVC-PERF-006/007) but keyed off delivered_at directly rather than an
 * anti-join against a separate delivery-log table.
 */
describe('CreditThresholdEvaluatorService — undelivered reconcile cron (Flux D Task 16)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let ds: DataSource;
  let queue: Queue;
  let redisClient: Redis;
  let svc: CreditThresholdEvaluatorService;
  let policy: CreditPolicyService;
  let orgId: string;
  let periodKey: string;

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
    redisClient = module.get(REDIS_CLIENT);
    await module.init();

    periodKey = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date()).periodKey;
  }, 120_000);

  afterAll(async () => {
    await queue.close();
    await module.close();
  });

  beforeEach(async () => {
    const orgRepo = ds.getRepository(Organization);
    // reconcileUndelivered() sweeps ALL orgs with no per-org filter (by
    // design — it's a global reconciler), so a leftover row from a prior
    // test's org would otherwise leak into this test's assertions.
    await ds.query('TRUNCATE credit_alert_state');
    const org = await orgRepo.save(orgRepo.create({ name: `credit-reconcile-test-${randomUUID()}` }));
    orgId = org.id;
    await queue.drain(true);
    await queue.clean(0, 1000, 'completed');
    await queue.clean(0, 1000, 'failed');
    // cron-lease.md gotcha: a lease left by a previous test's leased run()
    // makes this test's acquire attempt a silent no-op. DEL before every test.
    await redisClient.del('cron-leader:credit-alert-reconciler');
    await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, thresholdPercents: [80, 95] });
  });

  async function insertState(kind: string, opts: { deliveredAt?: Date; firedAgoInterval?: string; spentCredits?: bigint; allotmentCredits?: bigint } = {}): Promise<void> {
    await ds.query(
      `INSERT INTO credit_alert_state (org_id, period_key, threshold_kind, fired_at, delivered_at, spent_credits, allotment_credits)
       VALUES ($1, $2, $3, now() - interval '${opts.firedAgoInterval ?? '0 seconds'}', $4, $5, $6)`,
      [orgId, periodKey, kind, opts.deliveredAt ?? null, opts.spentCredits?.toString() ?? null, opts.allotmentCredits?.toString() ?? null],
    );
  }

  async function deliverJobs(): Promise<Array<Job<DeliverCreditAlertJob>>> {
    return (await queue.getJobs(['waiting', 'delayed', 'active', 'completed'])) as Array<Job<DeliverCreditAlertJob>>;
  }

  /**
   * Drives a real BullMQ job to terminal 'failed' state — attempts:1 means
   * its first processing failure has nowhere left to retry, so it moves
   * straight to 'failed' instead of a delayed retry. Mirrors what
   * DELIVER_CREDIT_ALERT_OPTIONS' 6-attempt exhaustion looks like on the
   * queue, without waiting through real exponential backoff.
   */
  async function addAndFailJob(jobId: string): Promise<void> {
    await queue.add(JOB_NAMES.DELIVER_CREDIT_ALERT, { orgId, periodKey, thresholdKind: 'PCT_80' }, { jobId, attempts: 1, removeOnFail: 1000 });
    const worker = new Worker(QUEUE_NAME, () => Promise.reject(new Error('forced failure for test')), { connection: { url: infra.redisUrl, maxRetriesPerRequest: null } });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for forced job failure')), 15_000);
        worker.on('failed', (job) => {
          if (job?.id === jobId) {
            clearTimeout(timer);
            resolve();
          }
        });
        worker.on('error', reject);
      });
    } finally {
      await worker.close();
    }
  }

  it('re-enqueues DELIVER_CREDIT_ALERT with the deterministic jobId for an undelivered row; skips a delivered row', async () => {
    await insertState('PCT_80');
    await insertState('PCT_95', { deliveredAt: new Date() });

    await svc.reconcileUndelivered();

    const jobs = (await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe(`deliver-credit-alert|${orgId}|${periodKey}|PCT_80`);
    expect(jobs[0].data).toEqual({
      orgId,
      periodKey,
      thresholdKind: 'PCT_80',
      type: NotificationTypeENUM.CREDIT_THRESHOLD,
      spentCredits: '0',
      allotmentCredits: '100',
      percent: 80,
    });
  });

  // TOK-BUG-011 residual: reconcile replays the FIRE-TIME snapshot rather
  // than re-querying current policy/spend. Negative control: under the old
  // re-query behavior this test would see spentCredits:'0'/
  // allotmentCredits:'500' (current state after the policy change below)
  // instead of the fire-time '85'/'100' — the exact staleness (and, worse,
  // percent/numbers inconsistency — 80% no longer describes 0/500) the
  // finding described, made concrete here as an allotment that changed
  // between fire and reconcile.
  it('replays the fire-time snapshot, not current policy/spend, when both are present on the row', async () => {
    await insertState('PCT_80', { spentCredits: 85n, allotmentCredits: 100n }); // fire-time reality: 85/100 = 85%
    // Current reality has since drifted — the allotment changed after this
    // alert fired but before it was reconciled.
    await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 500n, thresholdPercents: [80, 95] });

    await svc.reconcileUndelivered();

    const jobs = (await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].data.spentCredits).toBe('85');
    expect(jobs[0].data.allotmentCredits).toBe('100'); // fire-time, NOT the current 500
  });

  it('classifies CUTOFF and OVERAGE_CAP kinds with no percent field', async () => {
    await insertState('CUTOFF');

    await svc.reconcileUndelivered();

    const jobs = (await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].data.type).toBe(NotificationTypeENUM.CREDIT_CUTOFF);
    expect(jobs[0].data.percent).toBeUndefined();
  });

  it.each(['OVERAGE_STARTED', 'OVERAGE_CLOSED'])('classifies %s as an overage notification', async (kind) => {
    await insertState(kind);
    await svc.reconcileUndelivered();
    const jobs = (await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT);
    expect(jobs.map((j) => j.data.type)).toEqual([NotificationTypeENUM.CREDIT_OVERAGE]);
  });

  it('does NOT re-enqueue a row fired beyond the 35-day age bound (dead alert)', async () => {
    await insertState('PCT_80', { firedAgoInterval: '40 days' });

    await svc.reconcileUndelivered();

    expect((await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT)).toHaveLength(0);
  });

  it('re-enqueues a row just inside the 35-day age bound', async () => {
    await insertState('PCT_80', { firedAgoInterval: '30 days' });

    await svc.reconcileUndelivered();

    expect((await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT)).toHaveLength(1);
  });

  it('idempotent: re-running the sweep against the same undelivered row does not create a duplicate job', async () => {
    await insertState('PCT_80');

    await svc.reconcileUndelivered();
    const firstPass = (await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT);
    expect(firstPass).toHaveLength(1);
    const originalJobId = firstPass[0].id;

    await svc.reconcileUndelivered();
    const secondPass = (await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT);
    expect(secondPass).toHaveLength(1);
    expect(secondPass[0].id).toBe(originalJobId);
  });

  // Review follow-up: BullMQ's queue.add() with an existing jobId is a total
  // no-op while the job hash exists — including a job already in 'failed'
  // state (removeOnFail: 1000 retains it). Without clearing it first, a
  // reconcile of an alert whose delivery exhausted all 6 retries against a
  // down webhook would be a silent permanent no-op — exactly the
  // outage-recovery case the reconciler exists for.
  it('re-enqueues a fresh, processable job when the prior delivery attempt exhausted retries and moved to failed', async () => {
    await insertState('PCT_80');
    const jobId = `deliver-credit-alert|${orgId}|${periodKey}|PCT_80`;
    await addAndFailJob(jobId);

    const failedJob = await queue.getJob(jobId);
    expect(await failedJob!.isFailed()).toBe(true);

    await svc.reconcileUndelivered();

    const job = await queue.getJob(jobId);
    expect(job).toBeDefined();
    expect(job!.attemptsMade).toBe(0); // a fresh job, not the exhausted one
    expect(await job!.isFailed()).toBe(false);
    expect(await job!.getState()).toBe('waiting');
  });

  // FIX-BEFORE-CLOSE (final review): classifyThresholdKind throws on an
  // unrecognized threshold_kind; without a per-row try/catch that exception
  // would propagate out of the for-loop and, combined with `fired_at ASC`
  // ordering, permanently block every row behind the poison one from ever
  // being reconciled.
  it('a poison row (unrecognized threshold_kind) does not abort the sweep — a valid row behind it still gets re-enqueued', async () => {
    await insertState('SOME_FUTURE_KIND', { firedAgoInterval: '10 seconds' }); // fires classifyThresholdKind's throw
    await insertState('PCT_80', { firedAgoInterval: '5 seconds' }); // fired_at ASC puts this behind the poison row

    await expect(svc.reconcileUndelivered()).resolves.toBeUndefined();

    const jobs = (await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe(`deliver-credit-alert|${orgId}|${periodKey}|PCT_80`);
  });

  describe('reconcileUndeliveredCron — leader election (mirrors TOKSVC-BUG-014)', () => {
    it('acquires a free lease and runs the sweep', async () => {
      await insertState('PCT_80');

      await svc.reconcileUndeliveredCron();

      expect((await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT)).toHaveLength(1);
      const ttl = await redisClient.pttl('cron-leader:credit-alert-reconciler');
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(4 * 60 * 1000);
    });

    it('skips the sweep when another pod already holds the lease', async () => {
      await insertState('PCT_80');
      await redisClient.set('cron-leader:credit-alert-reconciler', '1', 'PX', 4 * 60 * 1000, 'NX');

      await svc.reconcileUndeliveredCron();

      expect((await deliverJobs()).filter((j) => j.name === JOB_NAMES.DELIVER_CREDIT_ALERT)).toHaveLength(0);
    });
  });
});
