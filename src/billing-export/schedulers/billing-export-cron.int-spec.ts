/**
 * Integration tests for BillingExportCron — verifies that the daily 00:30 UTC
 * cron picks the right orgs (active + billing_export_day_of_month matches
 * today's UTC day) and enqueues exactly one deliver-billing job per match.
 *
 * The @Cron decorator is NOT activated in tests (we don't import
 * ScheduleModule). Each scenario calls `cron.run(today)`, passing the FIXED
 * reference date below explicitly (TOKSVC-TEST-005) — run() accepts an
 * optional `todayOverride` for exactly this reason. Previously this suite
 * derived pastDay/futureDay from the real wall clock (`new Date()`), so three
 * tests conditionally `it.skip`'d near month boundaries (last ~3-4 days of the
 * month, and the 1st) and coverage silently varied with whatever day CI
 * happened to run. A fixed mid-month "today" makes every scenario exist and
 * run deterministically on every CI run.
 *
 * Calendar-arithmetic edge cases (month/year boundaries) are trusted to JS
 * Date — we just verify the right orgs got picked.
 *
 * BILL-6: short-month clamping, catch-up sweep.
 * BILL-12: zero-usage orgs are skipped (no $0 webhook).
 * BILL-13: one bad org does not abort the entire run.
 */
process.env.EXPORT_URL_SIGNING_KEY = 'test-jwt';

import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import type { Job } from 'bullmq';
import type { DeliverBillingJob } from '../../jobs/job-payloads.js';
import { DataSource } from 'typeorm';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import type { Redis } from 'ioredis';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { BillingExportService } from '../services/billing-export.service.js';
import { SignedUrlService } from '../services/signed-url.service.js';
import { BillingExportCron } from './billing-export-cron.js';
import { startOfMonthUTC } from '../../shared/period.helpers.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

describe('BillingExportCron (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let cron: BillingExportCron;
  let ds: DataSource;
  let queue: Queue;
  let redisClient: Redis;

  // Fixed reference "today" (TOKSVC-TEST-005) — day 15 of a 31-day month, far
  // from both month boundaries, so pastDay/futureDay/otherDay always exist and
  // no scenario needs a wall-clock-dependent it.skip. Passed explicitly to
  // every cron.run(today) call below; @Cron('30 0 * * *') itself is never
  // activated in this suite (no ScheduleModule import).
  const today = new Date(Date.UTC(2031, 0, 15)); // 2031-01-15T00:00:00Z
  const todayUtcDay = today.getUTCDate(); // 15
  const pastDay = todayUtcDay - 1; // 14 — already passed this month.
  const futureDay = todayUtcDay + 1; // 16 — not yet arrived this month.
  // otherDay must be a FUTURE day distinct from futureDay: the catch-up sweep's
  // day gate only excludes future-configured days (past/present days are
  // deliberately eligible for recovery — see the "H48 recovery" test below), so
  // a day-mismatch org used to assert "catch-up does NOT fire" must be a future
  // day or the assertion would contradict the H48 recovery guarantee.
  const otherDay = todayUtcDay + 8; // 23 — future, valid in every month, distinct from futureDay.

  // Last-month period start used for inserting events.
  const lastMonthFirst = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
  const periodStart = startOfMonthUTC(lastMonthFirst);

  let modelClaudeId: string;
  let priceClaudeId: string;

  beforeAll(async () => {
    infra = await acquireIntInfra();
    process.env.REDIS_URL = infra.redisUrl;

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: [Organization, UsageEvent, BillingExportRun, Llm, Model, ModelPrice],
          synchronize: false,
        }),
        TypeOrmModule.forFeature([Organization, BillingExportRun]),
        BullModule.forRoot({
          connection: { url: infra.redisUrl, maxRetriesPerRequest: null },
        }),
        BullModule.registerQueue({ name: QUEUE_NAME }),
      ],
      providers: [BillingExportCron, BillingExportService, SignedUrlService, redisTestProvider()],
    }).compile();

    cron = module.get(BillingExportCron);
    ds = module.get(DataSource);
    queue = module.get<Queue>(getQueueToken(QUEUE_NAME));
    redisClient = module.get<Redis>(REDIS_CLIENT);
    await module.init();
    // Push the seeded current price effective_from back so historical events work.
    await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01' WHERE effective_to IS NULL`);

    // Pull a seeded model for inserting events.
    const claudeRows: Array<{ model_id: string; price_id: string }> = await ds.query(
      `SELECT m.id AS model_id, mp.id AS price_id
         FROM models m
         JOIN model_prices mp ON mp.model_id = m.id AND mp.effective_to IS NULL
        WHERE m.slug = 'claude-sonnet-5-6' LIMIT 1`,
    );
    modelClaudeId = claudeRows[0].model_id;
    priceClaudeId = claudeRows[0].price_id;
  });

  afterAll(async () => {
    if (queue) await queue.close();
    if (module) await module.close();
  });

  beforeEach(async () => {
    await ds.query(`TRUNCATE billing_export_runs, usage_events RESTART IDENTITY CASCADE`);
    await ds.query(`DELETE FROM organizations`);
    // Release the daily cron leader lease. `cron.run()` SETs `cron-leader:billing-export-cron`
    // NX with a 2-hour PX TTL so only one pod fires per UTC day; in production that lease is
    // exactly right. But each test calls `cron.run()` afresh, so without clearing the key the
    // first test holds the lease and every later `cron.run()` short-circuits to leader=false →
    // {orgsTriggered:0}. Delete only this key (not flushdb) so the BullMQ queue state survives.
    await redisClient.del('cron-leader:billing-export-cron');
    await queue.drain(true);
    await queue.clean(0, 1000, 'completed');
    await queue.clean(0, 1000, 'failed');
  });

  async function insertEvent(orgId: string, occurredAt: string, costCents = 100): Promise<void> {
    await ds.query(
      `INSERT INTO usage_events
         (org_id, occurred_at, name, model_id, model_price_id,
          input_tokens, output_tokens, cost_cents)
       VALUES ($1, $2, 'test', $3, $4, 100, 100, $5)`,
      [orgId, occurredAt, modelClaudeId, priceClaudeId, costCents],
    );
  }

  /** Insert an event in the last-month period window. */
  async function insertLastMonthEvent(orgId: string): Promise<void> {
    // Use the 10th of last month as the event date.
    const eventDate = new Date(Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth(), 10));
    await insertEvent(orgId, eventDate.toISOString());
  }

  it('triggers only the active org whose billing_export_day_of_month matches today UTC', async () => {
    // Org A: matches today, active, has events → expect trigger.
    const aRows: Array<{ id: string }> = await ds.query(
      `INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Org A — match active', 'USD', true, todayUtcDay],
    );
    const orgAId = aRows[0].id;
    await insertLastMonthEvent(orgAId);

    // Org B: different day, active → expect skip.
    await ds.query(
      `INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month)
       VALUES ($1, $2, $3, $4)`,
      ['Org B — wrong day', 'USD', true, otherDay],
    );

    // Org C: matches today, INACTIVE → expect skip.
    await ds.query(
      `INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month)
       VALUES ($1, $2, $3, $4)`,
      ['Org C — inactive', 'USD', false, todayUtcDay],
    );

    const result = await cron.run(today);
    expect(result.orgsTriggered).toBe(1);

    const rows: Array<{ cnt: string; org_id: string }> = await ds.query(`SELECT COUNT(*)::text AS cnt, MAX(org_id::text) AS org_id FROM billing_export_runs`);
    expect(rows[0].cnt).toBe('1');
    expect(rows[0].org_id).toBe(orgAId);

    const jobs = (await queue.getJobs(['waiting', 'delayed', 'active'])) as Array<Job<DeliverBillingJob>>;
    expect(jobs.length).toBe(1);
    expect(jobs[0].name).toBe(JOB_NAMES.DELIVER_BILLING);
    expect(jobs[0].data.orgId).toBe(orgAId);
  });

  // token-svc-03-F6 / H48: a future-day org WITH events and no existing row must
  // NOT be catch-up-fired. This locks in the catch-up day gate (exportDay > today
  // → skip), which the original suite never exercised because every non-matching
  // org it inserted had ZERO events (skipped via periodHasEvents, not the day gate).
  it('token-svc-03-F6: future-day org WITH events is NOT catch-up-fired before its configured day', async () => {
    // Org configured for a day still in the future this month, active, WITH events
    // for the prior period and no existing billing_export_runs row.
    const rows: Array<{ id: string }> = await ds.query(
      `INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Org — future day with events', 'USD', true, futureDay],
    );
    const orgId = rows[0].id;
    await insertLastMonthEvent(orgId);

    const result = await cron.run(today);
    // The main loop does not fire it (wrong day) and the catch-up sweep must skip
    // it too (configured day has not yet arrived), so nothing is enqueued.
    expect(result.orgsTriggered).toBe(0);

    const runRows: Array<{ cnt: string }> = await ds.query(`SELECT COUNT(*)::text AS cnt FROM billing_export_runs WHERE org_id = $1`, [orgId]);
    expect(runRows[0].cnt).toBe('0');
    expect((await queue.getJobs(['waiting', 'delayed', 'active'])).length).toBe(0);
  });

  // BILL-12: zero-usage orgs skipped (no $0 webhook).
  it('BILL-12: skips an org with 0 usage events for the period', async () => {
    const aRows: Array<{ id: string }> = await ds.query(
      `INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Org — zero usage', 'USD', true, todayUtcDay],
    );
    const orgId = aRows[0].id;
    // NO events inserted.

    const result = await cron.run(today);
    expect(result.orgsTriggered).toBe(0);

    const rows: Array<{ cnt: string }> = await ds.query(`SELECT COUNT(*)::text AS cnt FROM billing_export_runs WHERE org_id = $1`, [orgId]);
    expect(rows[0].cnt).toBe('0');
    expect((await queue.getJobs(['waiting', 'delayed', 'active'])).length).toBe(0);
  });

  // BILL-13: one erroring org does not abort the entire run.
  it('BILL-13: one bad org does not abort processing of other orgs', async () => {
    // Org A: valid, matches today, has events — should be triggered.
    const aRows: Array<{ id: string }> = await ds.query(
      `INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Org A — valid', 'USD', true, todayUtcDay],
    );
    const orgAId = aRows[0].id;
    await insertLastMonthEvent(orgAId);

    // Org B: also matches today and HAS events, so it reaches enqueueIfMissing
    // (not skipped by periodHasEvents — that path is already covered by BILL-12
    // above and never enters the try/catch resilience branch billing-export-cron
    // .ts:92-96 exists to guard). Spy on BillingExportService.enqueueIfMissing to
    // reject ONLY for Org B, simulating a genuine per-org failure (TOKSVC-TEST-006/007
    // — the prior version of this test never injected a real error).
    const bRows: Array<{ id: string }> = await ds.query(
      `INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Org B — enqueue throws', 'USD', true, todayUtcDay],
    );
    const orgBId = bRows[0].id;
    await insertLastMonthEvent(orgBId);

    const billingExport = module.get<BillingExportService>(BillingExportService);
    // Capture the REAL (unspied) implementation, bound to its instance, before
    // jest.spyOn replaces billingExport.enqueueIfMissing below — an arrow that reads
    // billingExport.enqueueIfMissing at call time would recurse into the spy itself.
    // strictBindCallApply is off in this project's tsconfig, so .bind()'s return type
    // is `any`; assert it back to the method's real signature (a genuine narrowing,
    // not a masking eslint-disable).
    type EnqueueIfMissingFn = (orgId: string, periodStart: Date) => Promise<{ skipped: boolean; runId?: string }>;
    const original = billingExport.enqueueIfMissing.bind(billingExport) as EnqueueIfMissingFn;
    const enqueueSpy = jest.spyOn(billingExport, 'enqueueIfMissing').mockImplementation((orgId: string, periodStart: Date) => {
      if (orgId === orgBId) throw new Error('simulated enqueue failure for Org B');
      return original(orgId, periodStart);
    });

    try {
      const result = await cron.run(today);
      // Only Org A (whose enqueue succeeded) should be triggered; Org B's
      // thrown error is caught per-org (billing-export-cron.ts's try/catch)
      // and does not abort or reduce Org A's result.
      expect(result.orgsTriggered).toBe(1);

      const jobs = (await queue.getJobs(['waiting', 'delayed', 'active'])) as Array<Job<DeliverBillingJob>>;
      expect(jobs.length).toBe(1);
      expect(jobs[0].data.orgId).toBe(orgAId);

      // Org B's throw happened before any row was written for it.
      const orgBRows: Array<{ cnt: string }> = await ds.query(`SELECT COUNT(*)::text AS cnt FROM billing_export_runs WHERE org_id = $1`, [orgBId]);
      expect(orgBRows[0].cnt).toBe('0');
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  // H48 / token-svc-03-F1: catchUpMissingRows must honour billing_export_day_of_month.
  // An org configured for a day that is NOT today must NOT have a run created or a
  // webhook fired by the catch-up sweep, even when the org has prior-period events
  // and no existing run row for the period.
  it('H48: catch-up sweep does NOT create a run for an org whose billing day does not match today', async () => {
    // Insert an org whose export day is otherDay (guaranteed ≠ todayUtcDay).
    const rows: Array<{ id: string }> = await ds.query(
      `INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Org — wrong-day catch-up', 'USD', true, otherDay],
    );
    const orgId = rows[0].id;
    // Give it last-month events so the zero-usage guard doesn't short-circuit.
    await insertLastMonthEvent(orgId);
    // No billing_export_runs row for this org — the catch-up sweep will see it as
    // "missing" and (before the fix) would enqueue it regardless of billing day.

    await cron.run(today);

    // After the fix: no run row created, no job enqueued.
    const runRows: Array<{ cnt: string }> = await ds.query(`SELECT COUNT(*)::text AS cnt FROM billing_export_runs WHERE org_id = $1`, [orgId]);
    expect(runRows[0].cnt).toBe('0');

    const jobs = (await queue.getJobs(['waiting', 'delayed', 'active'])) as Array<Job<DeliverBillingJob>>;
    expect(jobs.length).toBe(0);
  });

  // H48 boundary case 1: catch-up DOES recover an org whose configured day has
  // already passed this month.  If the service was down on day N and today is day
  // N+k, the catch-up sweep must still enqueue the missing export.
  // Skipped only on the 1st of the month (no past day exists within the current month).
  it('H48 recovery: catch-up fires for an org whose billing day already passed this month (missed export)', async () => {
    // pastDay < todayUtcDay — the configured export day has already come and gone.
    const rows: Array<{ id: string }> = await ds.query(
      `INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month)
         VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Org — past day recovery', 'USD', true, pastDay],
    );
    const orgId = rows[0].id;
    await insertLastMonthEvent(orgId);
    // No billing_export_runs row — simulates the service being down on pastDay.

    await cron.run(today);

    // Catch-up must have created the missing run row.
    const runRows: Array<{ cnt: string }> = await ds.query(`SELECT COUNT(*)::text AS cnt FROM billing_export_runs WHERE org_id = $1`, [orgId]);
    expect(runRows[0].cnt).toBe('1');

    const jobs = (await queue.getJobs(['waiting', 'delayed', 'active'])) as Array<Job<DeliverBillingJob>>;
    expect(jobs.length).toBe(1);
    expect(jobs[0].data.orgId).toBe(orgId);
  });

  it('recovers a month that was missed as a whole, whatever the export day, and once only (003-04)', async () => {
    const [{ id }] = await ds.query<Array<{ id: string }>>(`INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month) VALUES ('Org — missed months', 'USD', true, $1) RETURNING id`, [futureDay]);
    // Today is 2031-01-15 and the export day the 16th: December is not due, the two before are, September is too old.
    for (const month of ['2030-12', '2030-11', '2030-10', '2030-09']) await insertEvent(id, `${month}-10T00:00:00Z`);

    for (let i = 0; i < 2; i++) {
      await cron.run(today);
      await redisClient.del('cron-leader:billing-export-cron');
      const runs = await ds.query<Array<{ month: string }>>(`SELECT to_char(period_start AT TIME ZONE 'UTC', 'YYYY-MM') AS month FROM billing_export_runs WHERE org_id = $1 ORDER BY 1`, [id]);
      expect(runs.map((r) => r.month)).toEqual(['2030-10', '2030-11']);
    }
  });

  // H48 boundary case 2: catch-up must NOT fire for an org whose configured day
  // has NOT yet arrived this month — that would be premature billing.
  // Skipped only when today >= 28 (no safe future day in [1,28]).
  it('H48 no-premature: catch-up does NOT fire for an org whose billing day is still in the future this month', async () => {
    // futureDay > todayUtcDay — the configured export day has not come yet.
    const rows: Array<{ id: string }> = await ds.query(
      `INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month)
         VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Org — future day no premature', 'USD', true, futureDay],
    );
    const orgId = rows[0].id;
    await insertLastMonthEvent(orgId);
    // No billing_export_runs row.

    await cron.run(today);

    // Catch-up must NOT have created a run row before the configured day arrives.
    const runRows: Array<{ cnt: string }> = await ds.query(`SELECT COUNT(*)::text AS cnt FROM billing_export_runs WHERE org_id = $1`, [orgId]);
    expect(runRows[0].cnt).toBe('0');

    const jobs = (await queue.getJobs(['waiting', 'delayed', 'active'])) as Array<Job<DeliverBillingJob>>;
    expect(jobs.length).toBe(0);
  });

  // BILL-6: short-month clamping — orgs configured for day 29-31 should fire on
  // the last day of Feb. We cannot test the full clamping in an int-spec without
  // changing system time, but we can verify the clamped-day logic by testing that
  // an org with billingExportDayOfMonth > daysInLastMonth still fires when today
  // matches the clamped day. This is exercised indirectly — the unit test covers
  // the math; here we just verify the cron doesn't crash with day-28 orgs.
  it('BILL-6: org with billingExportDayOfMonth=todayUtcDay has events and triggers', async () => {
    const rows: Array<{ id: string }> = await ds.query(
      `INSERT INTO organizations (name, currency, is_active, billing_export_day_of_month)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Org — today day', 'USD', true, todayUtcDay],
    );
    const orgId = rows[0].id;
    await insertLastMonthEvent(orgId);

    const result = await cron.run(today);
    expect(result.orgsTriggered).toBe(1);

    const runRows: Array<{ cnt: string }> = await ds.query(`SELECT COUNT(*)::text AS cnt FROM billing_export_runs WHERE org_id = $1`, [orgId]);
    expect(runRows[0].cnt).toBe('1');
  });
});
