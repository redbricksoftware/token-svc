/**
 * Integration test for AdminOrganizationsController's usage.csv route —
 * exercises GET /v1/admin/organizations/:id/usage.csv end-to-end: supertest →
 * controller → the REAL billing-export CsvStreamService → Postgres.
 *
 * This route deliberately reuses CsvStreamService AS-IS (no new row-assembly
 * logic), so this spec does not re-prove CsvStreamService's own correctness
 * (ordering, escaping, empty-period behavior — already covered by
 * billing-export/services/csv-stream.service.int-spec.ts). It proves only
 * this route's own wiring: guard family, required from/to validation,
 * org-existence check, and that CsvStreamService's billing-vetted header/rows
 * come through unchanged over this new path.
 *
 * Guards are overridden for the same reason as the billing-export CSV
 * int-spec: AdminApiKeyGuard/ApiKeyThrottlerGuard pull in ApiKeyService and
 * Redis-backed throttler storage, out of scope for a streaming-correctness test.
 */
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import request from 'supertest';
import type { Server } from 'node:http';
import { DataSource } from 'typeorm';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { Organization } from '../entities/organization.entity.js';
import { OrganizationsService } from '../services/organizations.service.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CsvStreamService } from '../../billing-export/services/csv-stream.service.js';
import { AdminOrganizationsController } from './admin-organizations.controller.js';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { ApiKeyService } from '../../auth/services/api-key.service.js';
import { UsageService } from '../../usage/services/usage.service.js';
import { adminGuardStub } from '../../../test/helpers/adminGuardStub.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';

jest.setTimeout(180_000);

describe('AdminOrganizationsController GET :id/usage.csv (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let app: INestApplication;
  let ds: DataSource;

  let orgId: string;
  let modelClaudeId: string;
  let priceClaudeId: string;

  beforeAll(async () => {
    infra = await acquireIntInfra();

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: [Organization, UsageEvent, Llm, Model, ModelPrice],
          synchronize: false,
        }),
        TypeOrmModule.forFeature([Organization]),
      ],
      controllers: [AdminOrganizationsController],
      providers: [
        OrganizationsService,
        CsvStreamService,
        // Only the usage.csv route is under test — the other constructor deps
        // (ApiKeyService, UsageService) are irrelevant stubs.
        { provide: ApiKeyService, useValue: {} },
        { provide: UsageService, useValue: { listForOrg: jest.fn() } },
      ],
    })
      .overrideGuard(AdminApiKeyGuard)
      .useValue(adminGuardStub)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = module.createNestApplication();
    await app.init();

    ds = module.get(DataSource);
    // Push the seeded current price effective_from back so historical events resolve their price.
    await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01' WHERE effective_to IS NULL`);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (module) await module.close();
  });

  beforeEach(async () => {
    await ds.query(`TRUNCATE usage_events RESTART IDENTITY CASCADE`);
    await ds.query(`DELETE FROM organizations`);

    ({ id: orgId } = await seedOrganization(ds, { name: 'Usage CSV Test Org', currency: 'USD' }));

    const claudeRows: Array<{ model_id: string; price_id: string }> = await ds.query(
      `SELECT m.id AS model_id, mp.id AS price_id
         FROM models m
         JOIN model_prices mp ON mp.model_id = m.id AND mp.effective_to IS NULL
        WHERE m.slug = 'claude-sonnet-5-6' LIMIT 1`,
    );
    modelClaudeId = claudeRows[0].model_id;
    priceClaudeId = claudeRows[0].price_id;
  });

  async function insertEvent(occurredAt: string, name: string, costCents: number): Promise<void> {
    await ds.query(
      `INSERT INTO usage_events (org_id, billing_org_id, occurred_at, name, model_id, model_price_id, cost_cents)
       VALUES ($1, $1, $2, $3, $4, $5, $6)`,
      [orgId, occurredAt, name, modelClaudeId, priceClaudeId, costCents],
    );
  }

  it('valid request -> 200 + CsvStreamService header + N rows within [from, to)', async () => {
    await insertEvent('2026-06-10T00:00:00Z', 'evt-a', 10);
    await insertEvent('2026-06-05T00:00:00Z', 'evt-b', 20);
    // Outside the requested window — must be excluded.
    await insertEvent('2026-07-01T00:00:00Z', 'evt-outside', 999);

    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${orgId}/usage.csv`)
      .query({ from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T00:00:00.000Z' });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="usage-${orgId}-2026-06-01T00:00:00.000Z-2026-06-30T00:00:00.000Z.csv"`);

    const lines = res.text.split('\n').filter((l) => l.length > 0);
    expect(lines).toHaveLength(3); // header + 2 in-window rows
    expect(lines[0]).toBe('id,occurred_at,name,description,llm_slug,model_slug,' + 'input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,cost_cents');
    const names = lines.slice(1).map((l) => l.split(',')[2]);
    expect(names).toEqual(['evt-b', 'evt-a']); // ASC by occurred_at
  });

  it('unknown orgId -> 404', async () => {
    const unknownId = '00000000-0000-4000-8000-0000000000ff';
    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${unknownId}/usage.csv`)
      .query({ from: '2026-06-01T00:00:00Z', to: '2026-06-30T00:00:00Z' });
    expect(res.status).toBe(404);
  });

  it('missing from -> 400', async () => {
    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${orgId}/usage.csv`)
      .query({ to: '2026-06-30T00:00:00Z' });
    expect(res.status).toBe(400);
  });

  it('missing to -> 400', async () => {
    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${orgId}/usage.csv`)
      .query({ from: '2026-06-01T00:00:00Z' });
    expect(res.status).toBe(400);
  });

  it('malformed from -> 400', async () => {
    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${orgId}/usage.csv`)
      .query({ from: 'not-a-date', to: '2026-06-30T00:00:00Z' });
    expect(res.status).toBe(400);
  });

  it('from >= to -> 400 (strict, unlike the paginated JSON route)', async () => {
    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${orgId}/usage.csv`)
      .query({ from: '2026-06-30T00:00:00Z', to: '2026-06-01T00:00:00Z' });
    expect(res.status).toBe(400);
  });

  it('empty window yields just the CsvStreamService header line', async () => {
    const res = await request(app.getHttpServer() as Server)
      .get(`/v1/admin/organizations/${orgId}/usage.csv`)
      .query({ from: '2026-06-01T00:00:00Z', to: '2026-06-30T00:00:00Z' });

    expect(res.status).toBe(200);
    const lines = res.text.split('\n').filter((l) => l.length > 0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe('id,occurred_at,name,description,llm_slug,model_slug,' + 'input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,cost_cents');
  });
});
