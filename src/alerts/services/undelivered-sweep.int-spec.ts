import { WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';
import { SWEEP_BATCH_SIZE } from '../shared/undelivered.js';
import { CreditThresholdEvaluatorService } from './credit-threshold-evaluator.service.js';
import { MeterThresholdEvaluatorService } from './meter-threshold-evaluator.service.js';

jest.setTimeout(180_000);

describe('the sweeps of undelivered alerts (int)', () => {
  let ds: DataSource;
  let redis: Redis;
  let queue: Queue;
  let orgId: string;
  let capId: string;
  let connection: { url: string; maxRetriesPerRequest: null };

  beforeAll(async () => {
    const infra = await acquireIntInfra();
    ds = await new DataSource({ type: 'postgres', url: infra.databaseUrl }).initialize();
    connection = { url: infra.redisUrl, maxRetriesPerRequest: null };
    redis = new Redis(infra.redisUrl, { maxRetriesPerRequest: null });
    queue = new Queue('sweeps', { connection });
  });
  afterAll(async () => {
    await queue?.close();
    redis?.disconnect();
    await ds?.destroy();
  });
  beforeEach(async () => {
    await redis.flushdb();
    await ds.query('TRUNCATE credit_alert_state, meter_alert_state');
    ({ id: orgId } = await seedOrganization(ds));
    capId = randomUUID();
    await ds.query(`INSERT INTO org_meter_caps (id, org_id, meter_slug, "window", hard_cap_micro, dimension_key, dimension_value) VALUES ($1, $2, 'calls', 'DAY', 10, 'region', 'eu')`, [capId, orgId]);
  });

  /** `count` alerts, the first of them the oldest; each has its number in its key. */
  const credit = {
    service: () => new CreditThresholdEvaluatorService(redis, {} as never, {} as never, {} as never, queue, ds),
    fire: (kind: string, from: number, count: number, ago = '1 day') =>
      ds.query(`INSERT INTO credit_alert_state (org_id, period_key, threshold_kind, spent_credits, allotment_credits, fired_at) SELECT $1, 'k' || n, $2, 8, 10, now() - $5::interval + n * interval '1 second' FROM generate_series($3::int, $4::int) n`, [orgId, kind, from, from + count - 1, ago]),
    key: (data: { periodKey: string }) => data.periodKey,
  };
  const meter = {
    service: () => new MeterThresholdEvaluatorService({} as never, queue, ds, redis),
    fire: (kind: string, from: number, count: number, ago = '1 day') =>
      ds.query(`INSERT INTO meter_alert_state (org_id, cap_id, window_key, threshold_kind, meter_slug, used_micro, limit_micro, fired_at) SELECT $1, $6, 'k' || n, $2, 'calls', 12, 10, now() - $5::interval + n * interval '1 second' FROM generate_series($3::int, $4::int) n`, [orgId, kind, from, from + count - 1, ago, capId]),
    key: (data: { windowKey: string }) => data.windowKey,
  };
  const queued = async (key: (data: never) => string) => (await queue.getJobs(['waiting'])).map((j) => key(j.data as never)).sort();

  describe.each([
    ['credit', credit],
    ['meter', meter],
  ])('%s', (_name, { service, fire, key }) => {
    it('take turns, so that alerts that always fail do not hold up newer ones', async () => {
      const svc = service();
      await fire('PCT_80', 1, SWEEP_BATCH_SIZE);
      await svc.reconcileUndelivered();
      expect(await queued(key)).toHaveLength(SWEEP_BATCH_SIZE);

      await queue.obliterate({ force: true }); // all of them have failed
      await fire('PCT_80', 1001, 3, '1 minute');
      await svc.reconcileUndelivered();
      expect(await queued(key)).toEqual(expect.arrayContaining(['k1001', 'k1002', 'k1003']));
      expect(await queued(key)).toHaveLength(SWEEP_BATCH_SIZE);

      // The three that had to wait for it come next.
      await queue.obliterate({ force: true });
      await svc.reconcileUndelivered();
      expect(await queued(key)).toEqual(expect.arrayContaining(['k498', 'k499', 'k500']));
    });

    it('leave a kind that nobody knows behind, and go on', async () => {
      await fire('SOME_KIND', 1, 1);
      await fire('PCT_80', 2, 1);
      await service().reconcileUndelivered();
      expect(await queued(key)).toEqual(['k2']);
    });

    it('do not send what was delivered or is older than 35 days', async () => {
      await fire('PCT_80', 1, 1);
      await ds.query(`UPDATE ${_name}_alert_state SET delivered_at = now()`);
      await fire('PCT_80', 2, 1, '36 days');
      await service().reconcileUndelivered();
      expect(await queued(key)).toEqual([]);
    });
  });

  it.each([
    ['HARD_CAP', { eventType: WebhookEventTypeENUM.METER_HARD_CAP_REACHED }],
    ['SOFT_CAP', { eventType: WebhookEventTypeENUM.METER_SOFT_CAP_REACHED }],
    ['PCT_75', { eventType: WebhookEventTypeENUM.METER_THRESHOLD_REACHED, percent: 75 }],
  ])('send a meter alert %s as it was when it fired, also after its job gave up', async (thresholdKind, expected) => {
    const jobId = `deliver-meter-alert|${orgId}|${capId}|k1|${thresholdKind}`;
    await queue.add('deliver-meter-alert', {}, { jobId, attempts: 1, removeOnFail: 1000 });
    const worker = new Worker('sweeps', () => Promise.reject(new Error('mail server is away')), { connection });
    await new Promise((r) => worker.once('failed', r));
    await worker.close();

    await meter.fire(thresholdKind, 1, 1);
    await meter.service().reconcileUndeliveredCron();
    const [job] = await queue.getJobs(['waiting']);
    expect(job.id).toBe(jobId);
    expect(job.data).toEqual({ orgId, capId, meterSlug: 'calls', window: 'DAY', windowKey: 'k1', thresholdKind, dimensionKey: 'region', dimensionValue: 'eu', usedMicro: '12', limitMicro: '10', ...expected });

    await meter.fire(thresholdKind, 2, 1);
    await meter.service().reconcileUndeliveredCron(); // another replica, in the same five minutes
    expect(await queue.getJobs(['waiting'])).toHaveLength(1);
  });
});
