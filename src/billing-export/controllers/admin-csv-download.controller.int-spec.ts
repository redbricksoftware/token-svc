/**
 * Integration test for AdminCsvDownloadController — exercises the
 * GET /v1/admin/organizations/:id/exports/:exportId.csv?sig=<jwt> endpoint
 * end-to-end: supertest → controller → CsvStreamService → Postgres.
 *
 * The route is intentionally NOT guarded by AdminApiKeyGuard — it's reached
 * by the customer's billing system via the `lineItemsUrl` in the webhook
 * payload, so authorization is purely the JWT signature on `?sig=...`.
 */
process.env.EXPORT_URL_SIGNING_KEY = 'test-jwt-csv-download';

import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import request from 'supertest';
import type { Server } from 'node:http';
import { DataSource } from 'typeorm';
import jwt from 'jsonwebtoken';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { CsvStreamService } from '../services/csv-stream.service.js';
import { SignedUrlService } from '../services/signed-url.service.js';
import { AdminCsvDownloadController } from './admin-csv-download.controller.js';
import { ApiKeyService } from '../../auth/services/api-key.service.js';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';

jest.setTimeout(180_000);

describe('AdminCsvDownloadController (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let app: INestApplication;
  let ds: DataSource;
  let signedUrl: SignedUrlService;

  let orgId: string;
  let exportId: string;
  let modelClaudeId: string;
  let priceClaudeId: string;

  // Fixed period: Jan 2024.
  const periodStart = new Date(Date.UTC(2024, 0, 1));
  const periodEnd = new Date(Date.UTC(2024, 1, 1));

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
        TypeOrmModule.forFeature([BillingExportRun]),
      ],
      controllers: [AdminCsvDownloadController],
      // SignedUrlService requires REDIS_CLIENT for JWT revocation checks.
      providers: [
        CsvStreamService,
        SignedUrlService,
        redisTestProvider(),
        // Two known keys, by scope; everything else is unknown.
        { provide: ApiKeyService, useValue: { verify: (key: string) => Promise.resolve(key === 'admin-key' ? { id: 'k1', scope: 'admin' } : key === 'org-key' ? { id: 'k2', scope: 'org' } : null) } },
      ],
    })
      // Guards have their own dependencies (ApiKeyService, ThrottlerStorage, etc.)
      // that are out of scope for this CSV-download integration test.
      .overrideGuard(AdminApiKeyGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = module.createNestApplication();
    await app.init();

    ds = module.get(DataSource);
    signedUrl = module.get(SignedUrlService);
    // Push the seeded current price effective_from back so historical events resolve their price.
    await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01' WHERE effective_to IS NULL`);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (module) await module.close();
  });

  beforeEach(async () => {
    await ds.query(`TRUNCATE billing_export_runs, usage_events RESTART IDENTITY CASCADE`);
    await ds.query(`DELETE FROM organizations`);

    ({ id: orgId } = await seedOrganization(ds, { name: 'CSV Download Test Org', currency: 'USD' }));

    const claudeRows: Array<{ model_id: string; price_id: string }> = await ds.query(
      `SELECT m.id AS model_id, mp.id AS price_id
         FROM models m
         JOIN model_prices mp ON mp.model_id = m.id AND mp.effective_to IS NULL
        WHERE m.slug = 'claude-sonnet-5-6' LIMIT 1`,
    );
    modelClaudeId = claudeRows[0].model_id;
    priceClaudeId = claudeRows[0].price_id;

    const runRows: Array<{ id: string }> = await ds.query(
      `INSERT INTO billing_export_runs
         (org_id, period_start, period_end, total_cost_cents, event_count, status, payload_hash)
       VALUES ($1, $2, $3, 0, 0, 'delivered', 'hash')
       RETURNING id`,
      [orgId, periodStart, periodEnd],
    );
    exportId = runRows[0].id;
  });

  async function insertEvent(occurredAt: string, name: string, costCents: number): Promise<void> {
    await ds.query(
      `INSERT INTO usage_events
         (org_id, billing_org_id, occurred_at, name, model_id, model_price_id, cost_cents, billing_export_run_id)
       VALUES ($1, $1, $2, $3, $4, $5, $6, $7)`,
      [orgId, occurredAt, name, modelClaudeId, priceClaudeId, costCents, exportId],
    );
  }

  it('valid signed URL → 200 + CSV body with header + N data rows', async () => {
    await insertEvent('2024-01-02T00:00:00Z', 'evt-a', 10);
    await insertEvent('2024-01-10T00:00:00Z', 'evt-b', 20);
    await insertEvent('2024-01-20T00:00:00Z', 'evt-c', 30);
    // TOK-BUG-001's assertConsistentWithFrozenTotal compares this run's frozen
    // total_cost_cents against the live usage_events sum and 409s on drift. The
    // shared beforeEach seeds the row at 0 (correct for the auth-failure tests
    // below, which add no events); this is the one test that adds real events,
    // so it alone must true up the frozen total to what it actually inserted.
    await ds.query(`UPDATE billing_export_runs SET total_cost_cents = 60 WHERE id = $1`, [exportId]);

    const sig = signedUrl.sign({ exportRunId: exportId, orgId });
    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${orgId}/exports/${exportId}.csv`)
      .query({ sig });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="export-${exportId}.csv"`);

    const lines = res.text.split('\n').filter((l) => l.length > 0);
    expect(lines).toHaveLength(4); // header + 3 data rows
    expect(lines[0]).toBe('id,occurred_at,name,description,llm_slug,model_slug,' + 'input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,cost_cents,month,not_billed');
    // Each line should have 13 comma-separated fields (no quoted fields here).
    for (let i = 1; i < lines.length; i++) {
      expect(lines[i].split(',')).toHaveLength(13);
    }
  });

  it('a receiver gets the file before it has answered the webhook, but not before the figures are there (004-02)', async () => {
    const get = () =>
      request(app.getHttpServer() as Server)
        .get(`/v1/admin/organizations/${orgId}/exports/${exportId}.csv`)
        .query({ sig: signedUrl.sign({ exportRunId: exportId, orgId }) });
    await ds.query(`UPDATE billing_export_runs SET status = 'pending' WHERE id = $1`, [exportId]);
    expect((await get()).status).toBe(200);
    await ds.query(`UPDATE billing_export_runs SET payload_hash = '' WHERE id = $1`, [exportId]);
    expect((await get()).status).toBe(409);
  });

  describe('admin key instead of a signed URL, as svc sends it (003-02)', () => {
    const get = (headers: Record<string, string>, query = '') =>
      request(app.getHttpServer() as Server)
        .get(`/v1/admin/organizations/${orgId}/exports/${exportId}.csv${query}`)
        .set(headers);

    it('a valid admin key gets the CSV', async () => {
      const res = await get({ 'X-Admin-Key': 'admin-key' });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
    });

    it.each([
      ['an org key', 'org-key'],
      ['an unknown key', 'nope'],
    ])('%s is refused', async (_name, key) => {
      expect((await get({ 'X-Admin-Key': key })).status).toBe(401);
    });

    it('an admin key does not rescue an invalid signature', async () => {
      expect((await get({ 'X-Admin-Key': 'admin-key' }, '?sig=bogus')).status).toBe(401);
    });
  });

  it('missing sig query param → 401', async () => {
    const res = await request(app.getHttpServer() as Server).get(`/v1/admin/organizations/${orgId}/exports/${exportId}.csv`);
    expect(res.status).toBe(401);
  });

  it('tampered sig → 401', async () => {
    const sig = signedUrl.sign({ exportRunId: exportId, orgId });
    // Flip a character in the payload section to invalidate the HMAC.
    const parts = sig.split('.');
    const payload = parts[1];
    const mid = Math.floor(payload.length / 2);
    const flipped = payload[mid] === 'A' ? 'B' : 'A';
    parts[1] = payload.slice(0, mid) + flipped + payload.slice(mid + 1);
    const tampered = parts.join('.');

    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${orgId}/exports/${exportId}.csv`)
      .query({ sig: tampered });

    expect(res.status).toBe(401);
  });

  it('signed for a different orgId → 401', async () => {
    const otherOrgId = '00000000-0000-0000-0000-000000000001';
    const sig = signedUrl.sign({ exportRunId: exportId, orgId: otherOrgId });

    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${orgId}/exports/${exportId}.csv`)
      .query({ sig });

    expect(res.status).toBe(401);
  });

  it('expired sig → 401', async () => {
    const expired = jwt.sign({ exportRunId: exportId, orgId }, process.env.EXPORT_URL_SIGNING_KEY!, { expiresIn: -1, algorithm: 'HS256' });

    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${orgId}/exports/${exportId}.csv`)
      .query({ sig: expired });

    expect(res.status).toBe(401);
  });

  it('valid sig but unknown exportId → 404', async () => {
    const unknownId = '00000000-0000-4000-8000-0000000000ff';
    const sig = signedUrl.sign({ exportRunId: unknownId, orgId });

    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${orgId}/exports/${unknownId}.csv`)
      .query({ sig });

    expect(res.status).toBe(404);
  });
});
