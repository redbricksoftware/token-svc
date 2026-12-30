// token-svc/test/admin-cross-org-cost.e2e-spec.ts
//
// The windows roll back from asOf, so the events are seeded at exact distances from one
// fixed asOf. The old spec seeded day rollups at arbitrary hours, which the writer never
// makes, and so did not see that "24h" began at midnight UTC. (token-svc-001-06, 019-02)
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Server } from 'node:http';
import { DataSource } from 'typeorm';
import { runAsAdmin } from '../src/db/rls/rls-context.js';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { ensureCleanDb } from './helpers/ensureCleanDb.js';
import { seedAdminApiKey } from './helpers/seedAdminApiKey.js';
import { jsonBody } from './helpers/jsonBody.js';
import { seedModelPrice, type ModelPriceSeed } from './helpers/seedModelPrice.js';

// Containers are started in globalSetup; env vars injected in setupFiles.
jest.setTimeout(240_000);

import supertestFn from 'supertest';

interface CrossOrgCostRow {
  orgId: string;
  cost24hCents: string;
  cost7dCents: string;
  events24h: string;
  events7d: string;
  unknownCostEvents24h: string;
  unknownCostEvents7d: string;
  lastEventAt: string;
}
interface CrossOrgSummaryResponse {
  items: CrossOrgCostRow[];
  nextCursor: string | null;
  asOf: string;
}

describe('GET /v1/admin/cost/cross-org-summary (e2e)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;
  let ds: DataSource;
  let price: ModelPriceSeed;
  /** Early in a UTC day: most of the 24 hours before it lie in the day before. */
  const AS_OF = new Date('2026-06-10T01:00:00.000Z');
  const SUMMARY = `/v1/admin/cost/cross-org-summary?asOf=${AS_OF.toISOString()}`;
  const HOUR_MS = 60 * 60 * 1000;

  async function seedOrg(id: string, name: string): Promise<void> {
    await runAsAdmin(() =>
      ds.query(
        `INSERT INTO organizations (id, name, root_org_id, billing_org_id, credit_pool_org_id, is_active, created_at, updated_at)
         VALUES ($1, $2, $1, $1, $1, true, now(), now())`,
        [id, name],
      ),
    );
  }
  async function seedEvent(orgId: string, occurredAt: Date, costCents: number | null): Promise<void> {
    await runAsAdmin(() =>
      ds.query(
        `INSERT INTO usage_events (org_id, billing_org_id, occurred_at, name, model_id, model_price_id, cost_cents)
         VALUES ($1, $1, $2, 'e2e', $3, $4, $5)`,
        [orgId, occurredAt, price.modelId, costCents === null ? null : price.modelPriceId, costCents],
      ),
    );
  }

  const orgA = '00000000-0000-0000-0000-00000000000a';
  const orgB = '00000000-0000-0000-0000-00000000000b';

  beforeAll(async () => {
    await ensureCleanDb();

    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);

    ds = app.get(DataSource);
    adminKey = await seedAdminApiKey();
    price = await runAsAdmin(() => seedModelPrice(ds));
    await seedOrg(orgA, 'Org A');
    await seedOrg(orgB, 'Org B');

    const before = (hours: number): Date => new Date(AS_OF.getTime() - hours * HOUR_MS);
    // Org A: 100c in the last 24 hours, 50c of them yesterday by UTC; 400c more in the 7 days.
    await seedEvent(orgA, before(0.5), 50);
    await seedEvent(orgA, before(23), 50);
    await seedEvent(orgA, before(25), 100);
    await seedEvent(orgA, before(72), 100);
    await seedEvent(orgA, before(7 * 24 - 0.5), 200);
    // The same UTC day as the event before, but more than 7 days ago.
    await seedEvent(orgA, before(7 * 24 + 0.5), 9999);
    await seedEvent(orgB, before(2), 50);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('returns {items, nextCursor, asOf} envelope with per-org rollup over both windows', async () => {
    const res = await server.get(SUMMARY).set('X-Admin-Key', adminKey).expect(200);

    const body = jsonBody<CrossOrgSummaryResponse>(res);
    // Paginated envelope
    expect(Array.isArray(body.items)).toBe(true);
    expect(body.nextCursor).toBeNull();
    expect(typeof body.asOf).toBe('string');

    const a = body.items.find((r) => r.orgId === orgA)!;
    const b = body.items.find((r) => r.orgId === orgB)!;

    expect(a).toBeDefined();
    expect(a.cost24hCents).toBe('100');
    expect(a.events24h).toBe('2');
    expect(a.cost7dCents).toBe('500');
    expect(a.events7d).toBe('5');

    expect(b).toBeDefined();
    expect(b.cost24hCents).toBe('50');
    expect(b.cost7dCents).toBe('50');
  });

  it('rejects without admin key (401)', async () => {
    await server.get('/v1/admin/cost/cross-org-summary').expect(401);
  });

  it('rejects invalid asOf with 400', async () => {
    await server.get('/v1/admin/cost/cross-org-summary?asOf=not-a-date').set('X-Admin-Key', adminKey).expect(400);
  });

  it('paginates: limit=1 returns one item + non-null nextCursor, second page returns the rest', async () => {
    const firstRes = await server.get(`${SUMMARY}&limit=1`).set('X-Admin-Key', adminKey).expect(200);

    const firstBody = jsonBody<CrossOrgSummaryResponse>(firstRes);
    expect(firstBody.items).toHaveLength(1);
    expect(firstBody.nextCursor).not.toBeNull();

    const secondRes = await server.get(`${SUMMARY}&limit=1&cursor=${firstBody.nextCursor!}`).set('X-Admin-Key', adminKey).expect(200);

    const secondBody = jsonBody<CrossOrgSummaryResponse>(secondRes);
    expect(secondBody.items).toHaveLength(1);
    // First and second pages must not return the same org
    expect(secondBody.items[0].orgId).not.toBe(firstBody.items[0].orgId);
  });

  it('returns empty items when nothing was used', async () => {
    // Use a different asOf far in the past where no events were seeded
    const pastAsOf = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
    const res = await server.get(`/v1/admin/cost/cross-org-summary?asOf=${pastAsOf}`).set('X-Admin-Key', adminKey).expect(200);

    const body = jsonBody<CrossOrgSummaryResponse>(res);
    expect(body.items).toHaveLength(0);
    expect(body.nextCursor).toBeNull();
  });

  // TOKSVC-TEST-001: without an upper bound, a historical asOf also counted what came later.
  it('counts an event at asOf, and none a millisecond later', async () => {
    const orgC = '00000000-0000-0000-0000-00000000000c';
    const asOf = new Date('2026-07-15T10:30:00.000Z');
    await seedOrg(orgC, 'Org C');
    await seedEvent(orgC, asOf, 42);
    await seedEvent(orgC, new Date(asOf.getTime() + 1), 999);

    const res = await server.get(`/v1/admin/cost/cross-org-summary?asOf=${asOf.toISOString()}`).set('X-Admin-Key', adminKey).expect(200);
    expect(jsonBody<CrossOrgSummaryResponse>(res).items).toEqual([expect.objectContaining({ orgId: orgC, cost24hCents: '42', events24h: '1', cost7dCents: '42', events7d: '1' })]);
  });

  it('counts the events whose cost is unknown on each page, and has the time of the last event', async () => {
    const [orgD, orgE] = ['00000000-0000-0000-0000-00000000000d', '00000000-0000-0000-0000-00000000000e'];
    const asOf = new Date('2026-08-15T10:30:00.000Z');
    const before = (hours: number): Date => new Date(asOf.getTime() - hours * HOUR_MS);
    await seedOrg(orgD, 'Org D');
    await seedOrg(orgE, 'Org E');
    await seedEvent(orgD, before(1), 42);
    await seedEvent(orgD, before(2), null);
    await seedEvent(orgE, before(3), null);
    await seedEvent(orgE, before(50), null);

    const page = async (cursor = '') => jsonBody<CrossOrgSummaryResponse>(await server.get(`/v1/admin/cost/cross-org-summary?asOf=${asOf.toISOString()}&limit=1${cursor}`).set('X-Admin-Key', adminKey).expect(200));
    const first = await page();
    expect(first.items).toEqual([expect.objectContaining({ orgId: orgD, cost24hCents: '42', unknownCostEvents24h: '1', unknownCostEvents7d: '1', lastEventAt: before(1).toISOString() })]);
    const second = await page(`&cursor=${first.nextCursor!}`);
    expect(second.items).toEqual([expect.objectContaining({ orgId: orgE, cost24hCents: '0', unknownCostEvents24h: '1', unknownCostEvents7d: '2', lastEventAt: before(3).toISOString() })]);
  });
});
