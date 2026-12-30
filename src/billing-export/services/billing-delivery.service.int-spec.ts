/**
 * Integration tests for BillingDeliveryService — exercises the
 * deliver(job) and recordFailure(job, attempts, error) paths against
 * TestContainers Postgres + Redis and a one-off `http.createServer` listener
 * that captures POST request method/url/headers/body so we can assert the
 * HMAC signature matches.
 *
 * The JobsDispatcher + BillingFailureListener are not included here; those
 * are queue plumbing exercised by the e2e test in D2. We invoke
 * `service.deliver()` / `.recordFailure()` directly so each scenario is
 * deterministic.
 */
process.env.EXPORT_URL_SIGNING_KEY = 'test-jwt-billing-delivery';

import { BullModule } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import * as http from 'node:http';
import { createHash } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { signWebhookBody } from '../../shared/network/index.js';

// Bypass the SSRF guard for this loopback integration test; keep real signing.
// Under native ESM jest.mock() does NOT intercept static imports, so we use the
// WEBHOOK_URL_POLICY_RELAXED env flag (checked by webhook-url-policy.ts) instead.
process.env.WEBHOOK_URL_POLICY_RELAXED ??= 'true';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { DeliverBillingJob } from '../../jobs/job-payloads.js';
import { QUEUE_NAME } from '../../jobs/queue.constants.js';
import { MailService } from '../../notifications/mail.service.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { startOfMonthUTC } from '../../shared/period.helpers.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { BillingDeliveryError, BillingDeliveryFailureCode, BillingDeliveryService } from './billing-delivery.service.js';
import { SignedUrlService } from './signed-url.service.js';
import { canonicalJson } from '../utils/canonical-json.js';
import { BREAKDOWN_SQL, BreakdownRow, mapBreakdownRows } from '../utils/breakdown-query.js';
import { URL_PLACEHOLDER } from '../utils/url-placeholder.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';

jest.setTimeout(180_000);

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface BillingPayload {
  orgId: string;
  currency: string;
  totalCents: string;
  eventCount: string;
  period: { start: string; end: string };
  breakdownByModel: unknown[];
  lineItemsUrl: string;
}

describe('BillingDeliveryService (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let svc: BillingDeliveryService;
  let ds: DataSource;
  let mailStub: { send: jest.Mock };

  let server: http.Server;
  let serverPort: number;
  let nextStatus = 200;
  let captured: CapturedRequest[] = [];

  const SECRET = 'shh-billing-int-test';
  const periodStart = startOfMonthUTC(new Date(Date.UTC(2024, 0, 15)));
  const periodEnd = new Date(Date.UTC(2024, 1, 1));

  let orgId: string;
  let runId: string;
  let modelClaudeId: string;
  let priceClaudeId: string;
  let modelGptId: string;
  let priceGptId: string;

  beforeAll(async () => {
    infra = await acquireIntInfra();
    process.env.REDIS_URL = infra.redisUrl;

    mailStub = { send: jest.fn().mockResolvedValue(undefined) };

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
      providers: [BillingDeliveryService, SignedUrlService, redisTestProvider(), { provide: MailService, useValue: mailStub }],
    }).compile();

    svc = module.get(BillingDeliveryService);
    ds = module.get(DataSource);
    await module.init();
    // Push the seeded current price effective_from back so historical 2024 events work.
    await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01' WHERE effective_to IS NULL`);

    // Bind a one-off HTTP server on an ephemeral port; reuse across tests.
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        captured.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.statusCode = nextStatus;
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    serverPort = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (module) await module.close();
  });

  const hookUrl = (path = '/billing-hook') => `http://127.0.0.1:${serverPort}${path}`;

  beforeEach(async () => {
    await ds.query(`TRUNCATE billing_export_runs, usage_events RESTART IDENTITY CASCADE`);
    await ds.query(`DELETE FROM organizations`);
    captured = [];
    nextStatus = 200;
    mailStub.send.mockReset();
    mailStub.send.mockResolvedValue(undefined);

    // Pull two distinct seeded models.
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
  });

  async function insertOrg(
    opts: {
      name?: string;
      billingWebhookUrl?: string | null;
      billingWebhookSecret?: string | null;
      emailRecipients?: string[];
      currency?: string;
    } = {},
  ): Promise<string> {
    const { id } = await seedOrganization(ds, {
      name: opts.name ?? 'Billing Delivery Test Org',
      billingWebhookUrl: opts.billingWebhookUrl === undefined ? hookUrl() : opts.billingWebhookUrl,
      billingWebhookSecret: opts.billingWebhookSecret === undefined ? SECRET : opts.billingWebhookSecret,
      emailRecipients: opts.emailRecipients ?? ['ops@example.com'],
      currency: opts.currency ?? 'USD',
    });
    return id;
  }

  async function insertEvent(modelId: string, priceId: string, occurredAt: string, costCents: number): Promise<void> {
    await ds.query(
      `INSERT INTO usage_events
         (org_id, billing_org_id, occurred_at, name, model_id, model_price_id,
          input_tokens, output_tokens, cost_cents)
       VALUES ($1, $1, $2, 'test', $3, $4, 100, 200, $5)`,
      [orgId, occurredAt, modelId, priceId, costCents],
    );
  }

  async function insertRun(
    opts: {
      totalCostCents?: number;
      eventCount?: number;
      status?: 'pending' | 'delivered' | 'failed';
      /** Pass an explicit payloadHash; defaults to '' (skips hash-check in deliver()). */
      payloadHash?: string;
    } = {},
  ): Promise<string> {
    const rows: Array<{ id: string }> = await ds.query(
      `INSERT INTO billing_export_runs
         (org_id, period_start, period_end, total_cost_cents, event_count,
          status, payload_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        orgId,
        periodStart,
        periodEnd,
        opts.totalCostCents ?? 0,
        opts.eventCount ?? 0,
        opts.status ?? 'pending',
        // Use empty string (falsy-for-hash-check) unless caller specifies a hash.
        opts.payloadHash ?? '',
      ],
    );
    return rows[0].id;
  }

  function jobFor(): DeliverBillingJob {
    return {
      exportRunId: runId,
      orgId,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
    };
  }

  async function getRunRow(): Promise<
    | {
        status: string;
        delivered_at: Date | null;
        attempts: number;
        last_error: string | null;
      }
    | undefined
  > {
    const rows: Array<{
      status: string;
      delivered_at: Date | null;
      attempts: number;
      last_error: string | null;
    }> = await ds.query(
      `SELECT status, delivered_at, attempts, last_error
         FROM billing_export_runs WHERE id = $1`,
      [runId],
    );
    return rows[0];
  }

  /**
   * Seed the run's payload_hash with the value deliver() will recompute, so the
   * BILL-5 gate passes and delivery proceeds. Mirrors deliver()'s hash calc using
   * the SAME shared utils (BREAKDOWN_SQL fallback + canonicalJson + placeholder)
   * — the full build→deliver→match round-trip over a REAL hash is covered
   * end-to-end by test/e2e/billing-export.e2e-spec.ts (no mirror there).
   * Previously these tests left payload_hash='' and relied on the empty-hash
   * SKIP — the exact billingdeliv-1-1 defect — so they now must anchor a real hash.
   */
  async function seedValidHash(opts: { totalCents: number | string; eventCount: number | string; currency?: string }): Promise<void> {
    const breakdownRows: BreakdownRow[] = await ds.query(BREAKDOWN_SQL, [orgId, periodStart, periodEnd]);
    const hashable = {
      orgId,
      currency: opts.currency ?? 'USD',
      period: { start: periodStart.toISOString(), end: periodEnd.toISOString() },
      totalCents: String(opts.totalCents),
      eventCount: String(opts.eventCount),
      breakdownByModel: mapBreakdownRows(breakdownRows),
      lineItemsUrl: `${URL_PLACEHOLDER}${runId}`,
    };
    const hash = createHash('sha256').update(canonicalJson(hashable)).digest('hex');
    await ds.query(`UPDATE billing_export_runs SET payload_hash = $1 WHERE id = $2`, [hash, runId]);
  }

  it('happy path: 200 → row marked delivered, signature matches, body shape valid', async () => {
    orgId = await insertOrg();
    // 3 events on claude (100+200+50=350) + 2 on gpt-6.2-sol (75+125=200) → 550 total, 5 events.
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-05T00:00:00Z', 100);
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-06T00:00:00Z', 200);
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-07T00:00:00Z', 50);
    await insertEvent(modelGptId, priceGptId, '2024-01-08T00:00:00Z', 75);
    await insertEvent(modelGptId, priceGptId, '2024-01-09T00:00:00Z', 125);
    runId = await insertRun({ totalCostCents: 550, eventCount: 5 });
    await seedValidHash({ totalCents: 550, eventCount: 5 });
    nextStatus = 200;

    await svc.deliver(jobFor());

    expect(captured).toHaveLength(1);
    expect(captured[0].method).toBe('POST');

    // Signature matches.
    const sigHeader = captured[0].headers['x-tokensvc-signature'];
    expect(typeof sigHeader).toBe('string');
    expect(sigHeader).toBe(signWebhookBody(captured[0].body, SECRET));

    // Payload shape.
    const parsed = JSON.parse(captured[0].body) as BillingPayload;
    expect(parsed.orgId).toBe(orgId);
    expect(parsed.currency).toBe('USD');
    expect(parsed.totalCents).toBe('550');
    expect(parsed.eventCount).toBe('5');
    expect(parsed.period.start).toBe(periodStart.toISOString());
    expect(parsed.period.end).toBe(periodEnd.toISOString());
    expect(Array.isArray(parsed.breakdownByModel)).toBe(true);
    expect(parsed.breakdownByModel).toHaveLength(2); // 2 distinct models
    expect(typeof parsed.lineItemsUrl).toBe('string');
    expect(parsed.lineItemsUrl).toMatch(new RegExp(`/v1/admin/organizations/${orgId}/exports/${runId}\\.csv\\?sig=`));

    // Row updated.
    const row = await getRunRow();
    expect(row).toBeDefined();
    expect(row!.status).toBe('delivered');
    expect(row!.delivered_at).toBeInstanceOf(Date);
    expect(row!.attempts).toBe(1);
    expect(row!.last_error).toBeNull();
  });

  it('in production: goes to a private host only while the operator lists it', async () => {
    const before = { env: process.env.NODE_ENV, url: process.env.PUBLIC_BASE_URL };
    process.env.NODE_ENV = 'production';
    process.env.PUBLIC_BASE_URL = 'https://usage.example.com';
    try {
      orgId = await insertOrg();
      runId = await insertRun({ totalCostCents: 0, eventCount: 0 });
      await seedValidHash({ totalCents: 0, eventCount: 0 });
      await expect(svc.deliver(jobFor())).rejects.toThrow('billingWebhookUrl: host not allowed');
      expect(captured).toHaveLength(0);
      process.env.WEBHOOK_ALLOWED_HOSTS = `127.0.0.1:${serverPort}`;
      await svc.deliver(jobFor());
      expect(captured).toHaveLength(1);
    } finally {
      process.env.NODE_ENV = before.env;
      if (before.url === undefined) delete process.env.PUBLIC_BASE_URL;
      else process.env.PUBLIC_BASE_URL = before.url;
      delete process.env.WEBHOOK_ALLOWED_HOSTS;
    }
  });

  it('5xx response → throws and row remains pending', async () => {
    orgId = await insertOrg();
    runId = await insertRun({ totalCostCents: 0, eventCount: 0 });
    await seedValidHash({ totalCents: 0, eventCount: 0 });
    nextStatus = 500;

    await expect(svc.deliver(jobFor())).rejects.toThrow(/billing webhook returned 500/);

    expect(captured).toHaveLength(1);
    const row = await getRunRow();
    expect(row!.status).toBe('pending');
    expect(row!.delivered_at).toBeNull();
    expect(row!.attempts).toBe(0);
  });

  it('no billing webhook URL configured → throws without POSTing', async () => {
    orgId = await insertOrg({ billingWebhookUrl: null });
    runId = await insertRun({ totalCostCents: 0, eventCount: 0 });

    await expect(svc.deliver(jobFor())).rejects.toThrow(/billing_webhook_url missing/);

    expect(captured).toHaveLength(0);
    const row = await getRunRow();
    expect(row!.status).toBe('pending');
  });

  it('webhook URL set but secret null → throws without POSTing', async () => {
    orgId = await insertOrg({ billingWebhookSecret: null });
    runId = await insertRun({ totalCostCents: 0, eventCount: 0 });

    await expect(svc.deliver(jobFor())).rejects.toThrow(/billing_webhook_secret missing/);

    expect(captured).toHaveLength(0);
    const row = await getRunRow();
    expect(row!.status).toBe('pending');
  });

  it('recordFailure marks the row failed and emails ops once per recipient', async () => {
    orgId = await insertOrg({ emailRecipients: ['ops@example.com', 'finance@example.com'] });
    runId = await insertRun({ totalCostCents: 0, eventCount: 0 });

    await svc.recordFailure(jobFor(), 10, 'simulated terminal failure');

    const row = await getRunRow();
    expect(row!.status).toBe('failed');
    expect(row!.attempts).toBe(10);
    // The DB row (admin-only, via serializeRun) keeps the raw internal detail.
    expect(row!.last_error).toBe('simulated terminal failure');

    expect(mailStub.send).toHaveBeenCalledTimes(2);
    const calls = mailStub.send.mock.calls.map((c: unknown[]) => c[0] as { to: string; subject: string; body: string });
    const recipients = calls.map((c) => c.to).sort();
    expect(recipients).toEqual(['finance@example.com', 'ops@example.com']);
    for (const call of calls) {
      expect(call.subject).toContain('billing export FAILED');
      expect(call.body).toContain('10 attempts');
      // TOKSVC-XUX-003: the customer-facing email must NOT carry the raw
      // internal failure detail — only an allow-listed safe summary.
      expect(call.body).not.toContain('simulated terminal failure');
      expect(call.body).toContain('Please contact support');
    }
  });

  // billingdeliv-1-5 (LOW): each structured failure code maps to its SPECIFIC
  // customer summary in the email (previously classified by fragile free-text
  // substring matching, and no test asserted the specific branches reached the
  // email). failedReason strings are built from the real BillingDeliveryError so
  // the test stays coupled to the SUT's code grammar, not a hand-copied prefix.
  it('billingdeliv-1-5: each structured failure code routes its specific summary into the email', async () => {
    orgId = await insertOrg({ emailRecipients: ['ops@example.com'] });
    runId = await insertRun({ totalCostCents: 0, eventCount: 0 });

    const GENERIC = 'internal or connectivity issue';
    const cases: Array<{ code: BillingDeliveryFailureCode; expected: string }> = [
      { code: BillingDeliveryFailureCode.WEBHOOK_CONFIG_MISSING, expected: 'not fully configured' },
      { code: BillingDeliveryFailureCode.HASH_INTEGRITY, expected: 'internal consistency check' },
      { code: BillingDeliveryFailureCode.WEBHOOK_NON_2XX, expected: 'did not return a success response' },
    ];

    for (const c of cases) {
      mailStub.send.mockReset();
      mailStub.send.mockResolvedValue(undefined);
      await ds.query(`UPDATE billing_export_runs SET status = 'pending' WHERE id = $1`, [runId]);
      const failedReason = new BillingDeliveryError(c.code, 'internal detail that must never surface').message;
      await svc.recordFailure(jobFor(), 10, failedReason);

      const body = (mailStub.send.mock.calls[0][0] as { body: string }).body;
      expect(body).toContain(c.expected); // the SPECIFIC summary reached the email
      expect(body).not.toContain(GENERIC); // did NOT silently degrade to the default
      expect(body).not.toContain('internal detail that must never surface'); // raw detail redacted
    }
  });

  it('tells the recipients once, however many pods hear of the failure (004-04)', async () => {
    orgId = await insertOrg({ emailRecipients: ['ops@example.com'] });
    runId = await insertRun({ totalCostCents: 0, eventCount: 0 });
    await Promise.all([1, 2, 3].map(() => svc.recordFailure(jobFor(), 10, 'first')));
    expect(mailStub.send).toHaveBeenCalledTimes(1);
    expect((await getRunRow())!.status).toBe('failed');
  });

  it('a late failure does not undo a delivery (004-04)', async () => {
    orgId = await insertOrg({ emailRecipients: ['ops@example.com'] });
    runId = await insertRun({ totalCostCents: 0, eventCount: 0 });
    await ds.query(`UPDATE billing_export_runs SET status = 'delivered' WHERE id = $1`, [runId]);
    await svc.recordFailure(jobFor(), 10, 'late');
    expect((await getRunRow())!.status).toBe('delivered');
    expect(mailStub.send).not.toHaveBeenCalled();
  });

  it('billingdeliv-1-5: an uncoded failedReason falls back to the generic summary (classifies by code, not substring)', async () => {
    orgId = await insertOrg({ emailRecipients: ['ops@example.com'] });
    runId = await insertRun({ totalCostCents: 0, eventCount: 0 });

    // A reworded/legacy throw WITHOUT the [CODE] prefix must NOT be classified by
    // free-text — it falls to the safe generic default. (Real deliver() throws
    // always carry the code, so this only degrades synthetic/foreign errors.)
    await svc.recordFailure(jobFor(), 10, 'billing webhook returned 503');

    const body = (mailStub.send.mock.calls[0][0] as { body: string }).body;
    expect(body).toContain('internal or connectivity issue');
    expect(body).not.toContain('did not return a success response');
  });

  // BILL-5: payload hash integrity gate.
  it('BILL-5: deliver throws when recomputed payload_hash mismatches stored hash', async () => {
    orgId = await insertOrg();
    runId = await insertRun({ totalCostCents: 0, eventCount: 0, payloadHash: 'deliberately-wrong-hash' });

    await expect(svc.deliver(jobFor())).rejects.toThrow(/payload_hash mismatch/);
    expect(captured).toHaveLength(0); // webhook NOT called

    const row = await getRunRow();
    expect(row!.status).toBe('pending'); // row remains pending — not delivered
  });

  // billingdeliv-1-1 (MED): a row whose build crashed between the INSERT (which
  // seeds payload_hash='') and the hash UPDATE must be REFUSED, not delivered
  // unverified. This is the real-DB regression test for the empty-hash bypass:
  // with the fix reverted (deliver skipping the check on empty hash), this row
  // would POST and be marked delivered.
  it('billingdeliv-1-1: deliver REFUSES and does NOT POST when payload_hash is empty', async () => {
    orgId = await insertOrg();
    // insertRun defaults payload_hash to '' — exactly the crashed-mid-build state.
    runId = await insertRun({ totalCostCents: 550, eventCount: 5 });
    // Seed events too, so the ONLY thing preventing delivery is the empty hash
    // (proves it's the gate, not missing data, that refuses).
    await insertEvent(modelClaudeId, priceClaudeId, '2024-01-05T00:00:00Z', 550);
    nextStatus = 200;

    await expect(svc.deliver(jobFor())).rejects.toThrow(/payload_hash is empty/);
    expect(captured).toHaveLength(0); // webhook NEVER called — no unverified export left the service

    const row = await getRunRow();
    expect(row!.status).toBe('pending'); // NOT delivered
    expect(row!.delivered_at).toBeNull();
  });

  // billingdeliv-1-4 (LOW): the delivered row must record the AUTHORITATIVE
  // attempt count threaded from the dispatcher (job.attemptsMade + 1), not the
  // never-bumped run.attempts+1 (always 1). A delivery that recovers on attempt
  // N must record attempts=N.
  it('billingdeliv-1-4: a delivery that recovers on attempt N records attempts=N', async () => {
    orgId = await insertOrg();
    runId = await insertRun({ totalCostCents: 0, eventCount: 0 });
    await seedValidHash({ totalCents: 0, eventCount: 0 });
    nextStatus = 200;

    // Simulate recovery on the 4th attempt (attemptsMade=3 → attempt number 4).
    await svc.deliver(jobFor(), 4);

    expect(captured).toHaveLength(1);
    const row = await getRunRow();
    expect(row!.status).toBe('delivered');
    expect(row!.attempts).toBe(4); // authoritative — NOT 1
  });

  it('recordFailure does not throw when mail.send fails', async () => {
    orgId = await insertOrg({ emailRecipients: ['ops@example.com'] });
    runId = await insertRun({ totalCostCents: 0, eventCount: 0 });
    mailStub.send.mockRejectedValueOnce(new Error('SMTP down'));

    await expect(svc.recordFailure(jobFor(), 10, 'boom')).resolves.toBeUndefined();

    const row = await getRunRow();
    expect(row!.status).toBe('failed');
    expect(row!.last_error).toBe('boom');
  });

  // BILL-7: lastError truncation.
  it('BILL-7: recordFailure truncates last_error to ~2KB', async () => {
    orgId = await insertOrg({ emailRecipients: [] });
    runId = await insertRun({ totalCostCents: 0, eventCount: 0 });

    const longError = 'x'.repeat(10_000);
    await svc.recordFailure(jobFor(), 5, longError);

    const row = await getRunRow();
    expect(row!.status).toBe('failed');
    // Should be truncated — well under 10 KB.
    expect(row!.last_error!.length).toBeLessThan(3_000);
    expect(row!.last_error).toContain('[truncated]');
  });
});
