import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { Server } from 'node:http';
import supertestFn from 'supertest';
import { AppModule } from '../src/app.module.js';
import { runAsAdmin } from '../src/db/rls/rls-context.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { DataSource } from 'typeorm';
import { ensureCleanDb } from './helpers/ensureCleanDb.js';
import { jsonBody } from './helpers/jsonBody.js';
import { seedAdminApiKey } from './helpers/seedAdminApiKey.js';
import { seedOrganization } from './helpers/seedOrganization.js';

jest.setTimeout(240_000);

describe('GET /v1/admin/usage/:orgId/by-metadata (e2e)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;
  let orgId: string;

  beforeAll(async () => {
    await ensureCleanDb();
    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);
    adminKey = await seedAdminApiKey();
    const ds = app.get(DataSource);
    orgId = await runAsAdmin(async () => {
      const [mine, other] = [await seedOrganization(ds, { name: 'Mine' }), await seedOrganization(ds, { name: 'Other' })];
      for (const [id, project] of [[mine.id, 'a b'], [mine.id, 'p2'], [other.id, 'secret']]) {
        await ds.query(
          `INSERT INTO usage_events (org_id, billing_org_id, uncatalogued_llm, uncatalogued_model, name, input_tokens, output_tokens, occurred_at, metadata)
           VALUES ($1, $1, 'acme', 'm1', 'x', 0, 0, '2026-05-10T00:00:00Z', jsonb_build_object('project', $2::text, 'session', 's1'))`,
          [id, project],
        );
      }
      return mine.id;
    });
  });
  afterAll(() => app?.close());

  const WINDOW = { from: '2026-05-01', to: '2026-06-01T00:00:00Z' };
  const get = (query: Record<string, string | string[]>, id = orgId) => server.get(`/v1/admin/usage/${id}/by-metadata`).query(query).set('X-Admin-Key', adminKey);

  it('returns the groups of this organization', async () => {
    const res = await get({ ...WINDOW, key: 'project', limit: '1', distinctKey: 'session', filterKey: 'session', filterValue: 's1', splitBy: 'MODEL' }).expect(200);
    const sums = (events: string) => ({ totalCostCents: '0', totalCreditsMicro: '0', eventCount: events, unknownCostEventCount: events });
    expect(jsonBody<unknown>(res)).toEqual({
      key: 'project', ...WINDOW, limit: 1,
      items: [{ value: 'a b', vendor: 'acme', model: 'm1', ...sums('1'), distinctCount: '1' }],
      totals: { groupCount: '2', ...sums('2') },
      withoutKey: sums('0'),
    });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('needs an admin key', async () => {
    await server.get(`/v1/admin/usage/${orgId}/by-metadata`).query({ ...WINDOW, key: 'project' }).expect(401);
  });

  it('refuses a bad query', async () => {
    await get({ ...WINDOW, key: `a'b` }).expect(400);
    await get({ ...WINDOW, key: ['a', 'b'] }).expect(400);
    await get({ ...WINDOW, key: 'a', limit: '101' }).expect(400);
  });

  it('refuses an organization id that is none', async () => {
    await get({ ...WINDOW, key: 'a' }, 'x').expect(400);
  });

  it('is in the OpenAPI description, as are the unknown costs across organizations', () => {
    const doc = SwaggerModule.createDocument(app, new DocumentBuilder().build());
    const op = doc.paths['/v1/admin/usage/{orgId}/by-metadata'].get!;
    const required = Object.fromEntries((op.parameters as Array<{ name: string; required: boolean }>).map((p) => [p.name, p.required]));
    expect(required).toEqual({ orgId: true, key: true, from: true, to: true, limit: false, distinctKey: false, filterKey: false, filterValue: false, splitBy: false });
    expect(op.responses['200']).toMatchObject({ content: { 'application/json': { schema: { $ref: '#/components/schemas/UsageByMetadataResponseDto' } } } });
    expect(doc.components!.schemas!.CrossOrgCostSummaryRowDto).toMatchObject({ properties: { unknownCostEvents24h: { type: 'string' }, unknownCostEvents7d: { type: 'string' }, lastEventAt: { type: 'string' } } });
  });
});
