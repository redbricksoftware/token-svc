/**
 * E2E coverage for the billing export pipeline.
 *
 * Boots the full Nest app (Postgres + Redis from globalSetup), bootstraps an
 * org with a billing webhook URL pointing at an in-process http server,
 * seeds 5 usage events spread across the prior calendar month, then triggers
 * the manual re-run endpoint. The BullMQ pipeline (BillingExportService →
 * JobsDispatcher → BillingDeliveryService) is exercised end-to-end; we assert
 * that:
 *   - the captured webhook is POSTed with a valid HMAC X-TokenSvc-Signature,
 *   - the JSON payload shape matches the spec (totals + breakdown + URL),
 *   - GET-ing the embedded `lineItemsUrl` through the same Nest server returns
 *     a CSV with the spec'd header and N+1 lines,
 *   - a single `billing_export_runs` row is recorded as `delivered` with
 *     `delivered_at` set and a 64-hex `payload_hash`.
 *
 * Because `lineItemsUrl` is built from `process.env.PUBLIC_BASE_URL` and the
 * service reads that env var lazily inside `BillingExportService.upsertAndEnqueue`
 * and `BillingDeliveryService.deliver`, this test calls `app.listen(0)` to bind
 * the Nest http server on an ephemeral port, then sets PUBLIC_BASE_URL to
 * `http://127.0.0.1:<that port>` BEFORE the manual-rerun POST is fired.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { runAsAdmin } from '../../src/db/rls/rls-context.js';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { verifyWebhookSignature } from '../../src/shared/network/index.js';
import { jsonBody } from '../helpers/jsonBody.js';
import { seedAdminApiKey } from '../helpers/seedAdminApiKey.js';

// Containers are started in globalSetup; env vars injected in setupFiles.
jest.setTimeout(240_000);

import supertestFn from 'supertest';

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface ExportRunResponse {
  id: string;
  status: string;
  totalCostCents: string;
  eventCount: string;
}

interface BillingPayload {
  orgId: string;
  currency: string;
  totalCents: string;
  eventCount: string;
  period: { start: string; end: string };
  breakdownByModel: Array<{ llm: string; model: string }>;
  lineItemsUrl: string;
}

interface ExportRunRow {
  status: string;
  delivered_at: string | null;
  payload_hash: string;
}

async function waitFor<T>(fn: () => T | Promise<T>, ms = 10_000, intervalMs = 100): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor: condition not met');
}

describe('Token-svc billing export (e2e)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let webhookServer: http.Server;
  let webhookPort: number;
  let appPort: number;
  let savedPublicBaseUrl: string | undefined;
  let requestLog: CapturedRequest[] = [];

  let adminKey: string;
  const WEBHOOK_SECRET = 'shh-billing-test-secret-ok';

  beforeAll(async () => {
    // 1. Bind a one-off webhook receiver on an ephemeral port BEFORE app starts.
    webhookServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        requestLog.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', () => resolve()));
    webhookPort = (webhookServer.address() as AddressInfo).port;

    // 2. Boot the Nest app and bind on an ephemeral port so the lineItemsUrl
    //    in the webhook payload can resolve back to this same server.
    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    await app.listen(0, '127.0.0.1');
    appPort = ((app.getHttpServer() as http.Server).address() as AddressInfo).port;

    // 3. PUBLIC_BASE_URL is read lazily by BillingExportService /
    //    BillingDeliveryService when they build the lineItemsUrl, so setting
    //    it AFTER listen() but BEFORE the export run is triggered is enough.
    savedPublicBaseUrl = process.env.PUBLIC_BASE_URL;
    process.env.PUBLIC_BASE_URL = `http://127.0.0.1:${appPort}`;

    server = supertestFn(app.getHttpServer() as http.Server);
    adminKey = await seedAdminApiKey();
  });

  afterAll(async () => {
    if (savedPublicBaseUrl === undefined) {
      delete process.env.PUBLIC_BASE_URL;
    } else {
      process.env.PUBLIC_BASE_URL = savedPublicBaseUrl;
    }
    await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
    await app?.close();
  });

  it('manual re-run POSTs signed payload, signs the CSV URL, and records delivered', async () => {
    requestLog = [];
    const ds = app.get(DataSource);

    // Seeded model_prices use `now()` for effective_from. Push them back so
    // historical (last-month) usage events resolve a price.
    await runAsAdmin(() => ds.query(`UPDATE model_prices SET effective_from = '2020-01-01' WHERE effective_to IS NULL`));

    // 1. Create the test org with a billing webhook pointing at our listener.
    let res = await server
      .post('/v1/admin/organizations')
      .set('X-Admin-Key', adminKey)
      .send({
        name: 'BillingExportE2EOrg',
        emailRecipients: ['ops@e2e.test'],
        billingExportDayOfMonth: 1,
      });
    expect(res.status).toBe(201);
    const orgId: string = jsonBody<{ id: string }>(res).id;

    res = await server
      .put(`/v1/admin/organizations/${orgId}/webhooks`)
      .set('X-Admin-Key', adminKey)
      .send({
        billingWebhookUrl: `http://127.0.0.1:${webhookPort}/billing`,
        billingWebhookSecret: WEBHOOK_SECRET,
        emailRecipients: ['ops@e2e.test'],
        billingExportDayOfMonth: 1,
      });
    expect(res.status).toBe(200);

    // 2. Issue an org API key (mirrors the alerts e2e even though we'll seed
    //    usage events directly via SQL — the key proves the org is wired up
    //    and is useful for any downstream debugging).
    res = await server.post(`/v1/admin/organizations/${orgId}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'billing-key' });
    expect(res.status).toBe(201);

    // 3. Resolve the seeded model + price ids for direct event seeding.
    const claudeRows = await ds.query<Array<{ model_id: string; price_id: string }>>(
      `SELECT m.id AS model_id, mp.id AS price_id
         FROM models m
         JOIN model_prices mp ON mp.model_id = m.id AND mp.effective_to IS NULL
        WHERE m.slug = 'claude-sonnet-5-6' LIMIT 1`,
    );
    const modelId = claudeRows[0].model_id;
    const priceId = claudeRows[0].price_id;

    // 4. Compute the prior calendar month UTC and seed 5 usage events spread
    //    across it (days 2/8/14/20/26 for variety; cents totals are arbitrary).
    const now = new Date();
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const period = `${lastMonth.getUTCFullYear()}-${String(lastMonth.getUTCMonth() + 1).padStart(2, '0')}`;
    const periodStartIso = lastMonth.toISOString();

    const eventCosts = [10, 20, 30, 40, 50]; // total = 150
    const eventDays = [2, 8, 14, 20, 26];
    for (let i = 0; i < eventCosts.length; i++) {
      const occurredAt = new Date(Date.UTC(lastMonth.getUTCFullYear(), lastMonth.getUTCMonth(), eventDays[i])).toISOString();
      await runAsAdmin(() =>
        ds.query(
          `INSERT INTO usage_events
             (org_id, billing_org_id, occurred_at, name, model_id, model_price_id,
              input_tokens, output_tokens, cost_cents)
           VALUES ($1, $1, $2, $3, $4, $5, 100, 200, $6)`,
          [orgId, occurredAt, `evt-${i}`, modelId, priceId, eventCosts[i]],
        ),
      );
    }
    const expectedTotal = eventCosts.reduce((a, b) => a + b, 0).toString();

    // 5. Trigger the manual re-run.
    res = await server.post(`/v1/admin/organizations/${orgId}/billing-export/run`).query({ period }).set('X-Admin-Key', adminKey);
    expect(res.status).toBe(201);
    const runResponse = jsonBody<ExportRunResponse>(res);
    expect(runResponse.status).toBe('pending');
    expect(runResponse.totalCostCents).toBe(expectedTotal);
    expect(runResponse.eventCount).toBe('5');
    const exportRunId: string = runResponse.id;

    // 6. Wait for the BullMQ worker to deliver the webhook.
    await waitFor(() => requestLog.length >= 1, 10_000);

    // 7a. Captured request shape.
    const captured = requestLog.find((r) => r.url === '/billing');
    expect(captured).toBeDefined();
    expect(captured!.method).toBe('POST');

    // 7b. Signature verifies against the captured raw body.
    const sigHeader = captured!.headers['x-tokensvc-signature'];
    expect(typeof sigHeader).toBe('string');
    expect(verifyWebhookSignature(captured!.body, sigHeader as string, WEBHOOK_SECRET)).toBe(true);

    // 7c. Payload shape + values.
    const payload = JSON.parse(captured!.body) as BillingPayload;
    expect(payload.orgId).toBe(orgId);
    expect(payload.currency).toBe('USD');
    expect(payload.totalCents).toBe(expectedTotal);
    expect(payload.eventCount).toBe('5');
    expect(payload.period.start).toBe(periodStartIso);
    expect(typeof payload.period.end).toBe('string');
    expect(Array.isArray(payload.breakdownByModel)).toBe(true);
    expect(payload.breakdownByModel.length).toBeGreaterThan(0);
    expect(typeof payload.breakdownByModel[0].llm).toBe('string');
    expect(payload.breakdownByModel[0].model).toBe('claude-sonnet-5-6');
    expect(typeof payload.lineItemsUrl).toBe('string');

    // 8. GET the lineItemsUrl through supertest. Parse host-relative path +
    //    query so we hit the in-process server instead of trying to open a
    //    fresh socket.
    const parsed = new URL(payload.lineItemsUrl);
    expect(parsed.host).toBe(`127.0.0.1:${appPort}`);
    expect(parsed.pathname).toBe(`/v1/admin/organizations/${orgId}/exports/${exportRunId}.csv`);
    const sig = parsed.searchParams.get('sig');
    expect(typeof sig).toBe('string');
    expect((sig as string).length).toBeGreaterThan(0);

    const csvRes = await server.get(parsed.pathname).query({ sig });
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers['content-type']).toMatch(/^text\/csv; charset=utf-8/);
    const csvBody = csvRes.text;
    expect(csvBody.startsWith('id,occurred_at,name,description,llm_slug,model_slug,' + 'input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,cost_cents')).toBe(true);
    const csvLines = csvBody.split('\n').filter((l) => l.length > 0);
    expect(csvLines).toHaveLength(eventCosts.length + 1); // header + N data rows

    // 9. billing_export_runs row recorded as delivered (poll: deliver-billing
    //    job may finish a tick after the webhook POST returns).
    const rows = await waitFor(async () => {
      const r = await runAsAdmin(() =>
        ds.query<ExportRunRow[]>(
          `SELECT status, delivered_at, payload_hash
             FROM billing_export_runs WHERE id = $1`,
          [exportRunId],
        ),
      );
      return r.length > 0 && r[0].status === 'delivered' ? r : null;
    }, 10_000);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('delivered');
    expect(rows[0].delivered_at).not.toBeNull();
    expect(rows[0].payload_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});
