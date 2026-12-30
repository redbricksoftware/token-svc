/**
 * Integration tests for IntegrityCheckService — exercises the daily integrity
 * check against TestContainers Postgres + Redis. We seed usage_events whose
 * SUM(cost_cents) matches one rollup row but disagrees with a second
 * (corrupted) rollup row, then assert the service flags the drift and emails
 * the configured ops recipients.
 *
 * The cron decorator is NOT activated (we don't import ScheduleModule); each
 * scenario calls `service.run()` directly.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { MailService } from '../../notifications/mail.service.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { startOfMonthUTC, startOfYearUTC } from '../../shared/period.helpers.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { UsageRollup } from '../../usage/entities/usage-rollup.entity.js';
import { IntegrityCheckService } from './integrity-check.service.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';

jest.setTimeout(180_000);

describe('IntegrityCheckService (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let service: IntegrityCheckService;
  let ds: DataSource;
  let redisClient: Redis;
  let mailStub: { send: jest.Mock };

  let orgId: string;
  let modelId: string;
  let modelPriceId: string;
  const now = new Date();
  const monthStart = startOfMonthUTC(now);
  const yearStart = startOfYearUTC(now);

  beforeAll(async () => {
    infra = await acquireIntInfra();
    process.env.REDIS_URL = infra.redisUrl;

    mailStub = { send: jest.fn().mockResolvedValue(undefined) };

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: [Organization, UsageEvent, UsageRollup, Llm, Model, ModelPrice],
          synchronize: false,
        }),
        TypeOrmModule.forFeature([UsageRollup, UsageEvent]),
      ],
      providers: [IntegrityCheckService, { provide: MailService, useValue: mailStub }, redisTestProvider()],
    }).compile();

    service = module.get(IntegrityCheckService);
    ds = module.get(DataSource);
    redisClient = module.get<Redis>(REDIS_CLIENT);
    await module.init();
  });

  afterAll(async () => {
    if (module) await module.close();
  });

  beforeEach(async () => {
    // remediation 5d9999d gave run() a 2h-TTL Redis leader lease
    // (cron-leader:integrity-check). The Redis container is shared across every
    // test in this file, so the first run() to win the lease would starve the
    // rest (they'd early-return { sampled: 0 }). Clear it before each test.
    await redisClient.del('cron-leader:integrity-check');

    await ds.query(`TRUNCATE usage_events, usage_rollups RESTART IDENTITY CASCADE`);
    await ds.query(`DELETE FROM organizations`);

    ({ id: orgId } = await seedOrganization(ds, { name: 'Integrity Test Org', currency: 'USD' }));

    // Reuse the seed-catalog migration's models, but to be safe, fetch one.
    const modelRows: Array<{ id: string }> = await ds.query(`SELECT id FROM models LIMIT 1`);
    modelId = modelRows[0].id;
    const priceRows: Array<{ id: string }> = await ds.query(`SELECT id FROM model_prices WHERE model_id = $1 LIMIT 1`, [modelId]);
    modelPriceId = priceRows[0].id;

    mailStub.send.mockReset();
    mailStub.send.mockResolvedValue(undefined);
  });

  /** Insert N events into the current month bucket; returns SUM(cost_cents). */
  async function seedMonthEvents(costsCents: number[]): Promise<bigint> {
    let sum = 0n;
    // Anchor inside both the current month (so it falls within monthStart..monthEnd)
    // AND within the last 24h (so the org appears in the top-orgs sample).
    const occurredAt = new Date(now.getTime() - 60_000); // 1 min ago
    for (const c of costsCents) {
      await ds.query(
        `INSERT INTO usage_events (
           org_id, billing_org_id, occurred_at, name, model_id, model_price_id,
           input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
           cost_cents
         ) VALUES ($1, $1, $2, 'evt', $3, $4, 0, 0, 0, 0, $5)`,
        [orgId, occurredAt, modelId, modelPriceId, c],
      );
      sum += BigInt(c);
    }
    return sum;
  }

  it('drift detected → mail sent when OPS_INTEGRITY_RECIPIENTS set', async () => {
    process.env.OPS_INTEGRITY_RECIPIENTS = 'ops@example.com';
    try {
      const sum = await seedMonthEvents([100, 200, 50]); // = 350¢
      // Correct rollup (matches event sum)
      await ds.query(
        `INSERT INTO usage_rollups (org_id, period_type, period_start, total_cost_cents, event_count)
         VALUES ($1, 'month', $2, $3, 3)`,
        [orgId, monthStart, sum.toString()],
      );
      // Corrupted rollup on a DIFFERENT period (so primary key holds): year, off-by-50.
      await ds.query(
        `INSERT INTO usage_rollups (org_id, period_type, period_start, total_cost_cents, event_count)
         VALUES ($1, 'year', $2, $3, 3)`,
        [orgId, yearStart, (sum + 50n).toString()],
      );

      const result = await service.run();

      expect(result.sampled).toBeGreaterThanOrEqual(1);
      expect(result.drifts).toBeGreaterThanOrEqual(1);
      expect(mailStub.send).toHaveBeenCalledTimes(1);
      const [{ to, subject }] = mailStub.send.mock.calls[0] as [{ to: string; subject: string; body: string }];
      expect(to).toBe('ops@example.com');
      expect(subject).toContain('integrity drift');
    } finally {
      delete process.env.OPS_INTEGRITY_RECIPIENTS;
    }
  });

  it('no drift: rollups match SUM(events) → drifts: 0, mail not called', async () => {
    process.env.OPS_INTEGRITY_RECIPIENTS = 'ops@example.com';
    try {
      const sum = await seedMonthEvents([100, 200]); // = 300¢
      await ds.query(
        `INSERT INTO usage_rollups (org_id, period_type, period_start, total_cost_cents, event_count)
         VALUES ($1, 'month', $2, $3, 2)`,
        [orgId, monthStart, sum.toString()],
      );

      const result = await service.run();

      expect(result.sampled).toBeGreaterThanOrEqual(1);
      expect(result.drifts).toBe(0);
      expect(mailStub.send).not.toHaveBeenCalled();
    } finally {
      delete process.env.OPS_INTEGRITY_RECIPIENTS;
    }
  });

  it('drift, no recipients env → drifts > 0 but mail NOT called', async () => {
    delete process.env.OPS_INTEGRITY_RECIPIENTS;
    const sum = await seedMonthEvents([10, 20]); // = 30¢
    // Insert a corrupted rollup (off by 50).
    await ds.query(
      `INSERT INTO usage_rollups (org_id, period_type, period_start, total_cost_cents, event_count)
       VALUES ($1, 'month', $2, $3, 2)`,
      [orgId, monthStart, (sum + 50n).toString()],
    );

    const result = await service.run();

    expect(result.sampled).toBeGreaterThanOrEqual(1);
    expect(result.drifts).toBeGreaterThanOrEqual(1);
    expect(mailStub.send).not.toHaveBeenCalled();
  });

  it('ARJ-3: connector_api cost-0 rollup alongside matching llm rollup → no drift', async () => {
    process.env.OPS_INTEGRITY_RECIPIENTS = 'ops@example.com';
    try {
      // Seed LLM events summing to 5000¢ in the current month.
      const sum = await seedMonthEvents([2000, 2000, 1000]); // = 5000¢
      expect(sum).toBe(5000n);

      // Insert matching llm rollup (totalCostCents = event sum).
      await ds.query(
        `INSERT INTO usage_rollups (org_id, period_type, period_start, source_type, total_cost_cents, event_count)
         VALUES ($1, 'month', $2, 'llm', $3, 3)`,
        [orgId, monthStart, sum.toString()],
      );

      // Insert connector_api rollup for the SAME (orgId, period_type, period_start) — cost is 0 by design.
      await ds.query(
        `INSERT INTO usage_rollups (org_id, period_type, period_start, source_type, total_cost_cents, event_count)
         VALUES ($1, 'month', $2, 'connector_api', 0, 7)`,
        [orgId, monthStart],
      );

      const result = await service.run();

      // The connector_api row should NOT produce a false drift.
      expect(result.sampled).toBeGreaterThanOrEqual(1);
      expect(result.drifts).toBe(0);
      expect(mailStub.send).not.toHaveBeenCalled();
    } finally {
      delete process.env.OPS_INTEGRITY_RECIPIENTS;
    }
  });
});
