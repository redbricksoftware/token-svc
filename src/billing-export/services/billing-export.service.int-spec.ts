/**
 * Integration tests for BillingExportService — exercises the cron-path
 * (enqueueIfMissing) and manual-rerun-path (enqueueRerun) entry points
 * against TestContainers Postgres + Redis. Verifies row upserts, payload-hash
 * stability, and that a deliver-billing job lands in the BullMQ queue with
 * the expected payload + retry options.
 *
 * The test does NOT register a worker — it inspects the queue directly.
 */
process.env.EXPORT_URL_SIGNING_KEY = 'test-jwt';

import { NotFoundException } from '@nestjs/common';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue, Worker } from 'bullmq';
import type { Job } from 'bullmq';
import { createHash } from 'node:crypto';
import type { DeliverBillingJob } from '../../jobs/job-payloads.js';
import { DataSource, type Repository } from 'typeorm';
import { canonicalJson } from '../utils/canonical-json.js';
import { URL_PLACEHOLDER } from '../utils/url-placeholder.js';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { startOfMonthUTC } from '../../shared/period.helpers.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import type { BillingWebhookBreakdownItem } from '../dto/billing-webhook-payload.dto.js';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { BillingExportService } from './billing-export.service.js';
import { StartupReconcilerService } from './startup-reconciler.service.js';
import { SignedUrlService } from './signed-url.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

describe('BillingExportService (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let svc: BillingExportService;
  let ds: DataSource;
  let queue: Queue;

  // Fixed period — Jan 2024.
  const periodStart = startOfMonthUTC(new Date(Date.UTC(2024, 0, 15)));

  let orgId: string;
  let modelClaudeId: string;
  let modelGptId: string;
  let priceClaudeId: string;
  let priceGptId: string;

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
      providers: [BillingExportService, SignedUrlService, redisTestProvider()],
    }).compile();

    svc = module.get(BillingExportService);
    ds = module.get(DataSource);
    queue = module.get<Queue>(getQueueToken(QUEUE_NAME));
    await module.init();
    // Push the seeded current price effective_from back so historical 2024 events work.
    await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01' WHERE effective_to IS NULL`);
  });

  afterAll(async () => {
    if (queue) await queue.close();
    if (module) await module.close();
  });

  beforeEach(async () => {
    await ds.query(`TRUNCATE billing_export_runs, usage_events RESTART IDENTITY CASCADE`);
    await ds.query(`DELETE FROM organizations`);

    const orgResult: Array<{ id: string }> = await ds.query(`INSERT INTO organizations (name, currency) VALUES ($1, $2) RETURNING id`, ['Billing Export Test Org', 'USD']);
    orgId = orgResult[0].id;

    // Pull two distinct seeded models + their current prices.
    const claudeRows: Array<{ model_id: string; price_id: string }> = await ds.query(
      `SELECT m.id AS model_id, mp.id AS price_id
         FROM models m
         JOIN model_prices mp ON mp.model_id = m.id AND mp.effective_to IS NULL
        WHERE m.slug = 'claude-sonnet-5-6' LIMIT 1`,
    );
    modelClaudeId = claudeRows[0].model_id;
    priceClaudeId = claudeRows[0].price_id;

    const gptRows: Array<{ model_id: string; price_id: string }> = await ds.query(
      `SELECT m.id AS model_id, mp.id AS price_id
         FROM models m
         JOIN model_prices mp ON mp.model_id = m.id AND mp.effective_to IS NULL
        WHERE m.slug = 'gpt-6.2-sol' LIMIT 1`,
    );
    modelGptId = gptRows[0].model_id;
    priceGptId = gptRows[0].price_id;

    await queue.drain(true);
    await queue.clean(0, 1000, 'completed');
    await queue.clean(0, 1000, 'failed');
  });

  async function insertEvent(modelId: string, priceId: string, occurredAt: string, costCents: number, served: { tierKey?: string; tierVersion?: string; providerSource?: string } = {}): Promise<void> {
    await ds.query(
      `INSERT INTO usage_events
         (org_id, occurred_at, name, model_id, model_price_id,
          input_tokens, output_tokens, cost_cents, tier_key, tier_version, provider_source)
       VALUES ($1, $2, 'test', $3, $4, 100, 100, $5, $6, $7, $8)`,
      [orgId, occurredAt, modelId, priceId, costCents, served.tierKey ?? null, served.tierVersion ?? null, served.providerSource ?? null],
    );
  }

  async function deliverJobs(): Promise<Array<Job<DeliverBillingJob>>> {
    return (await queue.getJobs(['waiting', 'delayed', 'active'])) as Array<Job<DeliverBillingJob>>;
  }

  async function getRunRow(): Promise<
    | {
        id: string;
        status: string;
        total_cost_cents: string;
        event_count: string;
        payload_hash: string;
        attempts: number;
      }
    | undefined
  > {
    const rows: Array<{
      id: string;
      status: string;
      total_cost_cents: string;
      event_count: string;
      payload_hash: string;
      attempts: number;
    }> = await ds.query(
      `SELECT id, status, total_cost_cents::text, event_count::text, payload_hash, attempts
         FROM billing_export_runs WHERE org_id = $1 AND period_start = $2`,
      [orgId, periodStart],
    );
    return rows[0];
  }

  it('no prior row → enqueueIfMissing creates row + job with expected payload', async () => {
    const costs = [100, 200, 50, 75, 125]; // sum = 550
    for (const c of costs) {
      await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', c);
    }

    const result = await svc.enqueueIfMissing(orgId, periodStart);
    expect(result.skipped).toBe(false);
    expect(result.runId).toMatch(/^[0-9a-f-]{36}$/);

    const row = await getRunRow();
    expect(row).toBeDefined();
    expect(row!.status).toBe('pending');
    expect(row!.total_cost_cents).toBe('550');
    expect(row!.event_count).toBe('5');
    expect(row!.payload_hash).toMatch(/^[0-9a-f]{64}$/);

    const jobs = await deliverJobs();
    expect(jobs.length).toBe(1);
    const job = jobs[0];
    expect(job.name).toBe(JOB_NAMES.DELIVER_BILLING);
    expect(job.data.exportRunId).toBe(result.runId);
    expect(job.data.orgId).toBe(orgId);
    expect(job.data.periodStart).toBe(periodStart.toISOString());
    expect(job.data.periodEnd).toBe(new Date(Date.UTC(2024, 1, 1)).toISOString());
    expect(job.opts.attempts).toBe(10);
    expect(job.opts.backoff).toEqual({ type: 'exponential', delay: 60_000 });
  });

  it('enqueueIfMissing is idempotent on existing delivered row', async () => {
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);
    await svc.enqueueIfMissing(orgId, periodStart);
    const firstRow = await getRunRow();
    expect(firstRow).toBeDefined();

    // Mark delivered + clear queue.
    await ds.query(`UPDATE billing_export_runs SET status = 'delivered', delivered_at = now() WHERE id = $1`, [firstRow!.id]);
    await queue.drain(true);

    const result = await svc.enqueueIfMissing(orgId, periodStart);
    expect(result.skipped).toBe(true);

    const rows: Array<{ cnt: string }> = await ds.query(`SELECT COUNT(*)::text AS cnt FROM billing_export_runs WHERE org_id = $1`, [orgId]);
    expect(rows[0].cnt).toBe('1');
    expect((await deliverJobs()).length).toBe(0);
  });

  it('enqueueIfMissing also skips an existing failed row (cron does not auto-retry)', async () => {
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);
    await svc.enqueueIfMissing(orgId, periodStart);
    const firstRow = await getRunRow();
    expect(firstRow).toBeDefined();

    await ds.query(`UPDATE billing_export_runs SET status = 'failed', last_error = 'boom', attempts = 10 WHERE id = $1`, [firstRow!.id]);
    await queue.drain(true);

    const result = await svc.enqueueIfMissing(orgId, periodStart);
    expect(result.skipped).toBe(true);

    const after = await getRunRow();
    expect(after!.id).toBe(firstRow!.id);
    expect(after!.status).toBe('failed'); // unchanged — only enqueueRerun retries
    expect(after!.attempts).toBe(10);
    expect((await deliverJobs()).length).toBe(0);
  });

  it('enqueueRerun upserts unconditionally, even when delivered', async () => {
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);
    await svc.enqueueIfMissing(orgId, periodStart);
    const firstRow = await getRunRow();
    expect(firstRow).toBeDefined();

    await ds.query(`UPDATE billing_export_runs SET status = 'delivered', delivered_at = now() WHERE id = $1`, [firstRow!.id]);
    await queue.drain(true);

    const runId = await svc.enqueueRerun(orgId, periodStart);
    expect(runId).toBe(firstRow!.id);

    const after = await getRunRow();
    expect(after!.status).toBe('pending');
    expect((await deliverJobs()).length).toBe(1);
  });

  it('payload_hash is stable across re-deliveries (same period + same events)', async () => {
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-11T12:00:00Z', 200);

    await svc.enqueueIfMissing(orgId, periodStart);
    const firstRow = await getRunRow();
    const firstHash = firstRow!.payload_hash;

    // Mark as delivered before re-running (BILL-2: pending guard blocks same-row rerun).
    await ds.query(`UPDATE billing_export_runs SET status = 'delivered', delivered_at = now() WHERE id = $1`, [firstRow!.id]);
    await queue.drain(true);

    await svc.enqueueRerun(orgId, periodStart);
    const secondHash = (await getRunRow())!.payload_hash;

    expect(firstHash).toBe(secondHash);
    expect(firstHash).toMatch(/^[0-9a-f]{64}$/);
  });

  // BILL-14 (hash-neutral refactor golden): the persisted payload_hash MUST be
  // sha256(canonicalJson(payload-with-URL_PLACEHOLDER)) — NOT a hash over a live
  // signed URL. buildLineItemsUrl used to sign a throwaway JWT that was then
  // overwritten by the placeholder before hashing; dropping it must leave the
  // hashable bytes byte-identical. Re-deriving the placeholder-based hash here and
  // asserting equality pins that structure: if the build path ever hashes the real
  // signed URL again, stored !== expected and this goes RED. (orgId/runId are random
  // per run, so we re-derive rather than pin an absolute digest.)
  it('BILL-14: persisted payload_hash is derived from the URL_PLACEHOLDER payload, not a live signed URL', async () => {
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);
    await insertEvent(modelGptId, priceGptId, '2024-01-11T12:00:00Z', 200);

    const result = await svc.enqueueIfMissing(orgId, periodStart);
    const runId = result.runId!;

    const rows: Array<{ payload_hash: string; total_cost_cents: string; event_count: string; breakdown_json: BillingWebhookBreakdownItem[]; currency: string }> = await ds.query(
      `SELECT r.payload_hash, r.total_cost_cents::text, r.event_count::text, r.breakdown_json, o.currency
         FROM billing_export_runs r JOIN organizations o ON o.id = r.org_id
        WHERE r.id = $1`,
      [runId],
    );
    const stored = rows[0];

    const periodEnd = new Date(Date.UTC(2024, 1, 1));
    const expectedHash = createHash('sha256')
      .update(
        canonicalJson({
          orgId,
          currency: stored.currency,
          period: { start: periodStart.toISOString(), end: periodEnd.toISOString() },
          totalCents: stored.total_cost_cents,
          eventCount: stored.event_count,
          breakdownByModel: stored.breakdown_json,
          lineItemsUrl: `${URL_PLACEHOLDER}${runId}`,
        }),
      )
      .digest('hex');

    expect(stored.payload_hash).toBe(expectedHash);
  });

  // BILL-2: double-deliver guard.
  it('BILL-2: enqueueRerun throws BadRequestException when row is pending and younger than stale window', async () => {
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);
    await svc.enqueueIfMissing(orgId, periodStart);
    const firstRow = await getRunRow();
    expect(firstRow).toBeDefined();
    expect(firstRow!.status).toBe('pending');

    // The row was just created (age < 5 min stale window) → should throw.
    await expect(svc.enqueueRerun(orgId, periodStart)).rejects.toThrow(/in-flight/);

    // Queue should still have exactly 1 job (from the first enqueue).
    const jobs = await deliverJobs();
    expect(jobs.length).toBe(1);
  });

  it('BILL-2: enqueueRerun succeeds when row is pending but older than the stale window', async () => {
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);
    await svc.enqueueIfMissing(orgId, periodStart);
    const firstRow = await getRunRow();
    expect(firstRow).toBeDefined();

    // Backdate the row's updated_at past the stale window (5 minutes) — the BILL-2
    // freshness check keys on updatedAt (bumped by the upsert), not created_at.
    await ds.query(`UPDATE billing_export_runs SET updated_at = now() - INTERVAL '10 minutes' WHERE id = $1`, [firstRow!.id]);
    await queue.drain(true);

    // Now the row is stale-pending → enqueueRerun should succeed.
    const runId = await svc.enqueueRerun(orgId, periodStart);
    expect(runId).toBe(firstRow!.id);
    const after = await getRunRow();
    expect(after!.status).toBe('pending');
    expect((await deliverJobs()).length).toBe(1);
  });

  // BILL-2: deterministic jobId prevents duplicate BullMQ jobs.
  it('BILL-2: deterministic jobId — re-enqueue replaces the existing job', async () => {
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);
    await svc.enqueueIfMissing(orgId, periodStart);
    const firstJobs = await deliverJobs();
    expect(firstJobs.length).toBe(1);
    const firstJobId = firstJobs[0].id;

    // Mark delivered + backdate so the stale guard allows a re-run.
    const firstRow = await getRunRow();
    await ds.query(`UPDATE billing_export_runs SET status = 'delivered', delivered_at = now(), created_at = now() - INTERVAL '10 minutes' WHERE id = $1`, [firstRow!.id]);
    await queue.drain(true);

    await svc.enqueueRerun(orgId, periodStart);
    const secondJobs = await deliverJobs();
    expect(secondJobs.length).toBe(1);
    // The deterministic jobId ensures the second job has the same BullMQ id.
    expect(secondJobs[0].id).toBe(firstJobId);
  });

  // BILL-2 keyed on updatedAt, NOT createdAt (I-F1).
  it('BILL-2 (updatedAt): a pending row with an ancient createdAt but a fresh updatedAt is still in-flight', async () => {
    // A row delivered long ago (ancient created_at) that a manual re-run just flipped
    // back to pending (fresh updated_at). A createdAt-based freshness check reads it as
    // ancient and waves a double-clicked second re-run straight past the guard.
    const periodEnd = new Date(Date.UTC(2024, 1, 1));
    await ds.query(
      `INSERT INTO billing_export_runs
         (org_id, period_start, period_end, total_cost_cents, event_count, status, payload_hash, created_at, updated_at)
       VALUES ($1, $2, $3, 0, 0, 'pending', 'deadbeef', now() - INTERVAL '40 days', now())`,
      [orgId, periodStart, periodEnd],
    );

    await expect(svc.enqueueRerun(orgId, periodStart)).rejects.toThrow(/in-flight/);
  });

  // BILL-9 incomplete-month gate enforced at the service, not only the controller (I-F2).
  it('BILL-9 (service gate): enqueueRerun rejects the current month at the service boundary', async () => {
    const currentMonth = svc.currentMonthStart();
    await expect(svc.enqueueRerun(orgId, currentMonth)).rejects.toThrow(/incomplete month/i);
  });

  it('BILL-9 (service gate): enqueueRerun rejects a future month', async () => {
    const future = startOfMonthUTC(new Date(Date.UTC(new Date().getUTCFullYear() + 1, 0, 1)));
    await expect(svc.enqueueRerun(orgId, future)).rejects.toThrow(/incomplete month/i);
  });

  // Unknown org → 404, not an opaque 500 (I-F6).
  it('BILL-16: an unknown (well-formed) org UUID → NotFoundException (404), not a 500', async () => {
    const missingOrgId = '11111111-1111-1111-1111-111111111111';
    const err = await svc.enqueueIfMissing(missingOrgId, periodStart).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).getStatus()).toBe(404);
  });

  // INSERT + hash UPDATE are atomic — a crash before the hash write leaves no row (I-F5).
  it('BILL-15: a failure during the hash write rolls the whole upsert back — no empty-hash row persists', async () => {
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);

    const isHashUpdate = (sql: unknown): boolean => typeof sql === 'string' && sql.includes('SET payload_hash = $1');
    // DataSource.query is the chokepoint for BOTH the transactional manager.query (fixed
    // code — EntityManager.query delegates here, forwarding the transaction's queryRunner
    // as its 3rd arg, which we MUST pass through or the INSERT escapes onto an autocommit
    // connection) and the bare this.ds.query (pre-fix code). Throwing on the hash UPDATE
    // therefore exercises the transaction boundary either way. Bind the original to the
    // single DataSource instance (with a concrete type so the pass-through stays type-safe)
    // so it keeps running the real query.
    type QueryFn = (query: string, parameters?: unknown[] | Record<string, unknown>, queryRunner?: unknown) => Promise<unknown>;
    const origQuery = ds.query.bind(ds) as QueryFn;
    const dsSpy = jest.spyOn(DataSource.prototype, 'query').mockImplementation((...args: Parameters<QueryFn>) => {
      if (isHashUpdate(args[0])) throw new Error('simulated crash before hash commit');
      return origQuery(...args);
    });

    try {
      await expect(svc.enqueueIfMissing(orgId, periodStart)).rejects.toThrow('simulated crash');
    } finally {
      dsSpy.mockRestore();
    }

    // Atomic: the INSERT shared the transaction with the failed hash UPDATE, so nothing
    // committed — not even a pending row with payload_hash=''.
    expect(await getRunRow()).toBeUndefined();
    // And no delivery job was enqueued for a row that doesn't exist.
    expect((await deliverJobs()).length).toBe(0);
  });

  it('per-model breakdown: total_cost_cents matches SUM across models', async () => {
    // 3 events on claude (100+200+50 = 350) + 2 on gpt-6.2-sol (75+125 = 200) → 550 total.
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-05T00:00:00Z', 100);
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-06T00:00:00Z', 200);
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-07T00:00:00Z', 50);
    await insertEvent(modelGptId, priceGptId, '2024-01-08T00:00:00Z', 75);
    await insertEvent(modelGptId, priceGptId, '2024-01-09T00:00:00Z', 125);

    const result = await svc.enqueueIfMissing(orgId, periodStart);
    expect(result.skipped).toBe(false);

    const row = await getRunRow();
    expect(row!.total_cost_cents).toBe('550');
    expect(row!.event_count).toBe('5');

    const jobs = await deliverJobs();
    expect(jobs.length).toBe(1);
    expect(jobs[0].data.exportRunId).toBe(result.runId);
  });

  // TOK-SEC-004 (bryced ruling 2026-08-02, "mask both billing paths"):
  // `breakdown_json` is persisted here and shipped verbatim as the outbound
  // webhook's `breakdownByModel`, so an unmasked breakdown disclosed the real
  // upstream vendor/model behind every KF-funded row to the customer's billing
  // system. This is the end-to-end half of the SQL-shape assertions in
  // `utils/breakdown-query.spec.ts`.
  describe('served-identity mask on the persisted breakdown', () => {
    async function getBreakdown(): Promise<BillingWebhookBreakdownItem[]> {
      const rows: Array<{ breakdown_json: BillingWebhookBreakdownItem[] }> = await ds.query(`SELECT breakdown_json FROM billing_export_runs WHERE org_id = $1 AND period_start = $2`, [orgId, periodStart]);
      return rows[0].breakdown_json;
    }

    it('renders a KF-tier row as its tier label and never the underlying vendor/model', async () => {
      await insertEvent(modelClaudeId, priceClaudeId, '2024-01-05T00:00:00Z', 100, { tierKey: 'FOCUS', tierVersion: '1.0.0' });

      await svc.enqueueIfMissing(orgId, periodStart);
      const breakdown = await getBreakdown();

      expect(breakdown).toEqual([{ llm: 'kineticflux', model: 'kf-tier:FOCUS 1.0.0', inputTokens: '100', outputTokens: '100', cacheWriteTokens: '0', cacheReadTokens: '0', costCents: '100' }]);
      expect(JSON.stringify(breakdown)).not.toContain('anthropic');
      expect(JSON.stringify(breakdown)).not.toContain('claude-sonnet-5-6');
    });

    // It is charged in credits, so it is beside the total since D108; the file masks it (csv-stream.service.spec).
    it('names no model for a PLATFORM row', async () => {
      await insertEvent(modelClaudeId, priceClaudeId, '2024-01-05T00:00:00Z', 40, { providerSource: 'PLATFORM' });

      await svc.enqueueIfMissing(orgId, periodStart);

      expect(await getBreakdown()).toEqual([]);
      const rows: unknown[] = await ds.query(`SELECT not_billed_json FROM billing_export_runs WHERE org_id = $1`, [orgId]);
      expect(rows).toEqual([{ not_billed_json: [{ kind: 'credits', costCents: '40', eventCount: '1' }] }]);
    });

    it('leaves BYO and legacy NULL-provider_source rows at full fidelity — the org already knows the key it paid for', async () => {
      await insertEvent(modelGptId, priceGptId, '2024-01-05T00:00:00Z', 30, { providerSource: 'BYO' });
      await insertEvent(modelGptId, priceGptId, '2024-01-06T00:00:00Z', 20);

      await svc.enqueueIfMissing(orgId, periodStart);
      const breakdown = await getBreakdown();

      // Both rows are unmasked AND identical, so they collapse to one group.
      expect(breakdown.map((b) => [b.llm, b.model, b.costCents])).toEqual([['openai', 'gpt-6.2-sol', '50']]);
    });

    it('collapses two DIFFERENT masked models under one tier into a single summed row', async () => {
      // The point of grouping by the masked expression: were the GROUP BY still
      // on the real slug, this would emit two 'kf-tier:DEEP 2.0.0' rows and leak
      // both the model count and the per-model cost split.
      await insertEvent(modelClaudeId, priceClaudeId, '2024-01-05T00:00:00Z', 100, { tierKey: 'DEEP', tierVersion: '2.0.0' });
      await insertEvent(modelGptId, priceGptId, '2024-01-06T00:00:00Z', 60, { tierKey: 'DEEP', tierVersion: '2.0.0' });

      await svc.enqueueIfMissing(orgId, periodStart);
      const breakdown = await getBreakdown();

      expect(breakdown).toHaveLength(1);
      expect(breakdown[0]).toMatchObject({ llm: 'kineticflux', model: 'kf-tier:DEEP 2.0.0', costCents: '160' });
    });
  });

  // ---------------------------------------------------------------------------
  // listAll — cross-org paginated list
  // ---------------------------------------------------------------------------

  describe('listAll', () => {
    /** Directly inserts a billing_export_run row for controlled test data. */
    async function insertRun(opts: { orgId: string; periodStart: Date; status: 'pending' | 'delivered' | 'failed'; createdAt: string }): Promise<string> {
      const periodEnd = new Date(Date.UTC(opts.periodStart.getUTCFullYear(), opts.periodStart.getUTCMonth() + 1, 1));
      const rows: Array<{ id: string }> = await ds.query(
        `INSERT INTO billing_export_runs
           (org_id, period_start, period_end, total_cost_cents, event_count,
            status, payload_hash, created_at, updated_at)
         VALUES ($1, $2, $3, 0, 0, $4, '', $5, $5)
         RETURNING id`,
        [opts.orgId, opts.periodStart, periodEnd, opts.status, opts.createdAt],
      );
      return rows[0].id;
    }

    it('0 runs → { items: [], nextCursor: null }', async () => {
      const result = await svc.listAll();
      expect(result).toEqual({ items: [], nextCursor: null });
    });

    it('3 runs (different statuses) → all returned in createdAt DESC order', async () => {
      const jan = startOfMonthUTC(new Date(Date.UTC(2024, 0, 1)));
      const feb = startOfMonthUTC(new Date(Date.UTC(2024, 1, 1)));
      const mar = startOfMonthUTC(new Date(Date.UTC(2024, 2, 1)));

      const idA = await insertRun({ orgId, periodStart: jan, status: 'delivered', createdAt: '2024-01-31T00:00:00Z' });
      const idB = await insertRun({ orgId, periodStart: feb, status: 'failed', createdAt: '2024-02-29T00:00:00Z' });
      const idC = await insertRun({ orgId, periodStart: mar, status: 'pending', createdAt: '2024-03-31T00:00:00Z' });

      const { items, nextCursor } = await svc.listAll();
      expect(items.map((r) => r.id)).toEqual([idC, idB, idA]);
      expect(nextCursor).toBeNull();
    });

    it('status filter narrows correctly', async () => {
      const jan = startOfMonthUTC(new Date(Date.UTC(2024, 0, 1)));
      const feb = startOfMonthUTC(new Date(Date.UTC(2024, 1, 1)));
      const mar = startOfMonthUTC(new Date(Date.UTC(2024, 2, 1)));

      await insertRun({ orgId, periodStart: jan, status: 'delivered', createdAt: '2024-01-31T00:00:00Z' });
      const idFailed = await insertRun({ orgId, periodStart: feb, status: 'failed', createdAt: '2024-02-29T00:00:00Z' });
      await insertRun({ orgId, periodStart: mar, status: 'pending', createdAt: '2024-03-31T00:00:00Z' });

      const { items, nextCursor } = await svc.listAll({ status: 'failed' });
      expect(items.length).toBe(1);
      expect(items[0].id).toBe(idFailed);
      expect(nextCursor).toBeNull();
    });

    it('only the runs of one organization, page by page', async () => {
      const [{ id: other }] = await ds.query<Array<{ id: string }>>(`INSERT INTO organizations (name) VALUES ('Other') RETURNING id`);
      const month = (m: number) => new Date(Date.UTC(2024, m, 1));
      const first = await insertRun({ orgId, periodStart: month(0), status: 'delivered', createdAt: '2024-01-31T00:00:00Z' });
      await insertRun({ orgId: other, periodStart: month(0), status: 'delivered', createdAt: '2024-02-01T00:00:00Z' });
      const second = await insertRun({ orgId, periodStart: month(1), status: 'delivered', createdAt: '2024-02-29T00:00:00Z' });
      await insertRun({ orgId, periodStart: month(2), status: 'failed', createdAt: '2024-03-31T00:00:00Z' });

      const page1 = await svc.listAll({ orgId, status: 'delivered', limit: 1 });
      expect(page1.items.map((r) => r.id)).toEqual([second]);
      const page2 = await svc.listAll({ orgId, status: 'delivered', limit: 1, cursor: page1.nextCursor! });
      expect(page2.items.map((r) => r.id)).toEqual([first]);
      expect(page2.nextCursor).toBeNull();
    });

    it('limit + cursor pagination — first page has 2, second has 1', async () => {
      const jan = startOfMonthUTC(new Date(Date.UTC(2024, 0, 1)));
      const feb = startOfMonthUTC(new Date(Date.UTC(2024, 1, 1)));
      const mar = startOfMonthUTC(new Date(Date.UTC(2024, 2, 1)));

      const idA = await insertRun({ orgId, periodStart: jan, status: 'pending', createdAt: '2024-01-31T00:00:00Z' });
      const idB = await insertRun({ orgId, periodStart: feb, status: 'pending', createdAt: '2024-02-29T00:00:00Z' });
      const idC = await insertRun({ orgId, periodStart: mar, status: 'pending', createdAt: '2024-03-31T00:00:00Z' });

      // Page 1 — limit 2 → newest two (idC, idB).
      const page1 = await svc.listAll({ limit: 2 });
      expect(page1.items.map((r) => r.id)).toEqual([idC, idB]);
      expect(page1.nextCursor).not.toBeNull();

      // Page 2 — cursor from page 1 → remaining one (idA).
      const page2 = await svc.listAll({ limit: 2, cursor: page1.nextCursor! });
      expect(page2.items.map((r) => r.id)).toEqual([idA]);
      expect(page2.nextCursor).toBeNull();
    });

    it('limit is capped at 500', async () => {
      // Verify no error; result is just the empty set since no rows inserted.
      const { items, nextCursor } = await svc.listAll({ limit: 9999 });
      expect(items).toEqual([]);
      expect(nextCursor).toBeNull();
    });

    // I-F3: a non-finite limit must clamp to the default, never reach `.take(NaN + 1)`.
    it('BILL-11: a non-finite limit (NaN) clamps to the default instead of throwing a 500', async () => {
      const jan = startOfMonthUTC(new Date(Date.UTC(2024, 0, 1)));
      const feb = startOfMonthUTC(new Date(Date.UTC(2024, 1, 1)));
      await insertRun({ orgId, periodStart: jan, status: 'pending', createdAt: '2024-01-31T00:00:00Z' });
      await insertRun({ orgId, periodStart: feb, status: 'pending', createdAt: '2024-02-29T00:00:00Z' });

      // NaN previously flowed into `.take(NaN + 1)` and TypeORM threw a non-HTTP error.
      const res = await svc.listAll({ limit: Number.NaN });
      expect(res.items.length).toBe(2);
      expect(res.nextCursor).toBeNull();
    });

    // I-F7: keyset needs a unique tiebreaker so same-createdAt rows can't be skipped.
    it('BILL-1 (tiebreaker): rows sharing an identical createdAt are not skipped across a page boundary', async () => {
      // Two rows with the SAME created_at (to the microsecond). Without a unique secondary
      // key in the ORDER BY + cursor, a keyset on createdAt alone skips one across pages.
      const jan = startOfMonthUTC(new Date(Date.UTC(2024, 0, 1)));
      const feb = startOfMonthUTC(new Date(Date.UTC(2024, 1, 1)));
      const sameTs = '2024-03-31T00:00:00.000000Z';
      const idA = await insertRun({ orgId, periodStart: jan, status: 'pending', createdAt: sameTs });
      const idB = await insertRun({ orgId, periodStart: feb, status: 'pending', createdAt: sameTs });

      const seen: string[] = [];
      let cursor: string | null = null;
      // Page one row at a time; a total order on (createdAt, id) must surface both rows.
      for (let i = 0; i < 5; i++) {
        const page: { items: BillingExportRun[]; nextCursor: string | null } = await svc.listAll({ limit: 1, cursor: cursor ?? undefined });
        seen.push(...page.items.map((r) => r.id));
        cursor = page.nextCursor;
        if (!cursor) break;
      }

      expect(seen).toHaveLength(2);
      expect(new Set(seen)).toEqual(new Set([idA, idB]));
    });

    // BILL-1: cursor guard — garbage input → 400 BadRequestException.
    it('BILL-1: garbage cursor → throws BadRequestException, not 500', async () => {
      await expect(svc.listAll({ cursor: 'notbase64!!!' })).rejects.toThrow('invalid cursor');
    });

    it('BILL-1: base64 of non-JSON → throws BadRequestException', async () => {
      const badCursor = Buffer.from('this is not json').toString('base64');
      await expect(svc.listAll({ cursor: badCursor })).rejects.toThrow('invalid cursor');
    });

    it('BILL-1: base64 of JSON with wrong shape → throws BadRequestException', async () => {
      const badCursor = Buffer.from(JSON.stringify({ wrong: 'shape' })).toString('base64');
      await expect(svc.listAll({ cursor: badCursor })).rejects.toThrow('invalid cursor');
    });

    it('BILL-1: base64 of JSON with invalid date createdAt → throws BadRequestException', async () => {
      const badCursor = Buffer.from(JSON.stringify({ createdAt: 'not-a-date', id: '00000000-0000-0000-0000-000000000000' })).toString('base64');
      await expect(svc.listAll({ cursor: badCursor })).rejects.toThrow('invalid cursor');
    });

    it('BILL-1: base64 of JSON with non-UUID id → throws BadRequestException', async () => {
      const badCursor = Buffer.from(JSON.stringify({ createdAt: new Date().toISOString(), id: 'not-a-uuid' })).toString('base64');
      await expect(svc.listAll({ cursor: badCursor })).rejects.toThrow('invalid cursor');
    });

    // BILL-11: status filter validation.
    it('BILL-11: unknown status value → throws BadRequestException', async () => {
      await expect(svc.listAll({ status: 'shipped' })).rejects.toThrow(/Invalid status/);
    });

    it('BILL-11: valid status values are accepted', async () => {
      for (const s of ['pending', 'delivered', 'failed'] as const) {
        await expect(svc.listAll({ status: s })).resolves.toBeDefined();
      }
    });
  });

  /**
   * BullMQ ignores an add() whose jobId still exists, and finished jobs are
   * retained (removeOnComplete/removeOnFail: 1000). These run a real worker, so
   * the retained job is a real one.
   */
  describe('re-run while BullMQ still retains the finished job (003-01, 004-01)', () => {
    const jobId = () => `billing-deliver|${orgId}|${periodStart.toISOString()}`;

    /** Runs the queued job once with `handler` and waits until it is finished for good. */
    async function finishJob(handler: () => Promise<void>, event: 'completed' | 'failed'): Promise<void> {
      const job = await queue.getJob(jobId());
      job!.opts.attempts = 1;
      await queue.remove(jobId());
      await queue.add(JOB_NAMES.DELIVER_BILLING, job!.data, { ...job!.opts, jobId: jobId() });
      const worker = new Worker(QUEUE_NAME, handler, { connection: { url: infra.redisUrl, maxRetriesPerRequest: null } });
      await new Promise<void>((resolve) => worker.once(event, () => resolve()));
      await worker.close();
      expect(await queue.getJobState(jobId())).toBe(event);
    }

    async function exported(finished: 'completed' | 'failed'): Promise<string> {
      await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);
      const { runId } = await svc.enqueueIfMissing(orgId, periodStart);
      await finishJob(() => (finished === 'completed' ? Promise.resolve() : Promise.reject(new Error('endpoint down'))), finished);
      await ds.query(`UPDATE billing_export_runs SET status = $2 WHERE id = $1`, [runId, finished === 'completed' ? 'delivered' : 'failed']);
      return runId!;
    }

    it.each(['completed', 'failed'] as const)('a %s export is queued for delivery again', async (finished) => {
      const runId = await exported(finished);
      expect(await svc.enqueueRerun(orgId, periodStart)).toBe(runId);
      expect((await deliverJobs()).map((j) => [j.id, j.data.exportRunId])).toEqual([[jobId(), runId]]);
    });

    it.each(['completed', 'failed'] as const)('the startup reconciler recovers a pending row whose job had %s', async (finished) => {
      const runId = await exported(finished);
      await ds.query(`UPDATE billing_export_runs SET status = 'pending', created_at = now() - interval '1 hour' WHERE id = $1`, [runId]);
      const reconciler = new StartupReconcilerService({} as never, ds.getRepository(BillingExportRun), queue);
      await reconciler.reconcile();
      expect((await deliverJobs()).map((j) => j.data.exportRunId)).toContain(runId);
    });

    it('a delivery that is running is not restarted, and its row is left alone', async () => {
      await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);
      await svc.enqueueIfMissing(orgId, periodStart);
      await ds.query(`UPDATE billing_export_runs SET attempts = 3, updated_at = now() - interval '1 hour' WHERE org_id = $1`, [orgId]);
      let release = (): void => undefined;
      const running = new Promise<void>((resolve) => (release = resolve));
      const worker = new Worker(QUEUE_NAME, () => running, { connection: { url: infra.redisUrl, maxRetriesPerRequest: null } });
      await new Promise<void>((resolve) => worker.once('active', () => resolve()));
      try {
        await expect(svc.enqueueRerun(orgId, periodStart)).rejects.toThrow(/in-flight/);
        expect((await getRunRow())!.attempts).toBe(3);
      } finally {
        release();
        await worker.close();
      }
    });

    it('a re-run that started before another one was delivered does not deliver a second time', async () => {
      await svc.enqueueRerun(orgId, periodStart);
      await ds.query(`UPDATE billing_export_runs SET status = 'delivered'`);
      await queue.drain(true);

      // The slow request has passed its checks when the fast one runs and is delivered.
      const orgRepo: Repository<Organization> = ds.getRepository(Organization);
      const slowOrgRepo = Object.create(orgRepo) as Repository<Organization>;
      slowOrgRepo.findOne = async (opts) => {
        await svc.enqueueRerun(orgId, periodStart);
        await ds.query(`UPDATE billing_export_runs SET status = 'delivered'`);
        await queue.drain(true); // as good as delivered and gone
        return orgRepo.findOne(opts);
      };
      const slow = new BillingExportService(ds.getRepository(BillingExportRun), slowOrgRepo, ds, queue);

      await expect(slow.enqueueRerun(orgId, periodStart)).rejects.toMatchObject({ status: 400 });
      expect(await queue.getJobCountByTypes('waiting', 'delayed', 'active')).toBe(0);
      expect(await ds.query(`SELECT status FROM billing_export_runs`)).toEqual([{ status: 'delivered' }]);
    });

    it('the first exports of a period, requested at the same moment: one is accepted', async () => {
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => svc.enqueueRerun(orgId, periodStart)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await queue.getJobCountByTypes('waiting', 'delayed', 'active')).toBe(1);
    });

    it('a delivery waiting for its next retry keeps that one job', async () => {
      await insertEvent(modelClaudeId, priceClaudeId, '2024-01-10T12:00:00Z', 100);
      await svc.enqueueIfMissing(orgId, periodStart);
      await ds.query(`UPDATE billing_export_runs SET updated_at = now() - interval '1 hour' WHERE org_id = $1`, [orgId]);
      await svc.enqueueRerun(orgId, periodStart);
      expect(await deliverJobs()).toHaveLength(1);
    });
  });
});
