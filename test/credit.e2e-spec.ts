// token-svc/test/credit.e2e-spec.ts
//
// Task 16a: ADMIN credit HTTP surface (peg + tier-rate authoring/publish +
// reconciliation), behind the admin API key. Exercises the happy path against
// the catalog-seeded anthropic/claude-opus-5-6 model (added by migration
// 1781180000000-current-model-catalog) so publish resolves a real
// ModelPrice without any manual catalog seeding — mirrors
// tier-credit-rate.service.int-spec.ts's BASE_DRAFT.
//
// Task 16b: CLIENT-facing read surface — the published rate card
// (GET /v1/credit/rate-card). Org key for the cross-org authz assertion is
// seeded via the existing admin POST /v1/admin/organizations/:id/api-keys
// endpoint (issueKey) — no new seeding helper needed; the plaintext org key
// is returned exactly once in that response, same as the admin-key issue
// flow.
//
// Task 16b originally also covered per-org credit balance
// (GET /v1/organizations/:orgId/credit/balance) here. Flux D Task 6 retired
// that controller and moved the (now richer, CreditVerdictDTO-shaped) route
// to credit-policy/controllers/org-credit.controller.ts — see
// test/credit-policy.e2e-spec.ts for its coverage.
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Server } from 'node:http';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { ensureCleanDb } from './helpers/ensureCleanDb.js';
import { seedAdminApiKey } from './helpers/seedAdminApiKey.js';
import { jsonBody } from './helpers/jsonBody.js';

jest.setTimeout(240_000);

import supertestFn from 'supertest';

interface PegResponse {
  id: string;
  creditValueMicroCents: string;
  effectiveFrom: string;
  createdBy: string | null;
}

interface TierRateResponse {
  id: string;
  tierKey: string;
  version: string;
  status: string;
  computedBlendedMarginBps: number | null;
  publishedBy: string | null;
}

interface IssuedAdminKeyResponse {
  id: string;
  name: string;
  plaintext: string;
}

interface MarginReadout {
  hasPrice: boolean;
  costPerCreditMicroCents: { input: number; output: number; cacheRead: number; cacheWrite: number };
  perTypeMarginBps: { input: number; output: number; cacheRead: number; cacheWrite: number };
  blendedMarginBps: number;
}

interface PublishResponse {
  rate: TierRateResponse;
  marginReadout: MarginReadout;
}

interface ReconRow {
  key: string;
  creditsMicro: string;
  costCents: string;
  revenueMicroCents: string;
  realizedMarginBps: number;
}

interface RateCardItem {
  tierKey: string;
  version: string;
  provider: string;
  modelSlug: string;
  inPerCredit: number;
  outPerCredit: number;
  cacheReadPerCredit: number;
  cacheWritePerCredit: number;
}

interface IssuedOrgKeyResponse {
  id: string;
  name: string;
  prefix: string;
  plaintext: string;
}

describe('Admin credit HTTP surface (e2e)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;
  let orgAKey: string;

  beforeAll(async () => {
    await ensureCleanDb();

    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);

    adminKey = await seedAdminApiKey();

    // Seed one org + an org-scoped key, for the rate-card read-surface e2e's
    // (Task 16b) — reuses the existing admin organizations + api-keys
    // endpoints rather than a new seeding helper.
    const orgAPost = await server.post('/v1/admin/organizations').set('X-Admin-Key', adminKey).send({ name: 'Credit Rate Card Org A' }).expect(201);
    const orgAId = jsonBody<{ id: string }>(orgAPost).id;
    const orgAKeyPost = await server.post(`/v1/admin/organizations/${orgAId}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'org-a-e2e-key' }).expect(201);
    orgAKey = jsonBody<IssuedOrgKeyResponse>(orgAKeyPost).plaintext;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('rejects a request with no X-Admin-Key header (401)', async () => {
    await server.get('/v1/admin/credit/peg').expect(401);
  });

  it('sets a peg, reads it back as a string, drafts + publishes a tier rate with a positive margin readout, and lists reconciliation', async () => {
    // 1. Set the peg.
    const pegPost = await server.post('/v1/admin/credit/peg').set('X-Admin-Key', adminKey).send({ creditValueMicroCents: '990000', effectiveFrom: '2020-01-01T00:00:00.000Z', createdBy: 'e2e-test' }).expect(201);
    const posted = jsonBody<PegResponse>(pegPost);
    expect(posted.creditValueMicroCents).toBe('990000');
    expect(typeof posted.creditValueMicroCents).toBe('string');

    // 2. Read the peg back.
    const pegGet = await server.get('/v1/admin/credit/peg').set('X-Admin-Key', adminKey).expect(200);
    expect(jsonBody<{ creditValueMicroCents: string }>(pegGet)).toEqual({ creditValueMicroCents: '990000' });

    // 3. Draft a DEEP tier rate against the catalog-seeded anthropic/claude-opus-5-6 model.
    const draftPost = await server
      .post('/v1/admin/credit/tier-rates')
      .set('X-Admin-Key', adminKey)
      .send({
        tierKey: 'DEEP',
        version: '1.0',
        provider: 'anthropic',
        modelSlug: 'claude-opus-5-6',
        inPerCredit: 440,
        outPerCredit: 88,
        cacheReadPerCredit: 4400,
        cacheWritePerCredit: 352,
      })
      .expect(201);
    const draft = jsonBody<TierRateResponse>(draftPost);
    expect(draft.status).toBe('DRAFT');
    expect(draft.id).toEqual(expect.any(String));

    // 4. Publish it — assert both the returned rate and the margin readout.
    const publishPost = await server.post(`/v1/admin/credit/tier-rates/${draft.id}/publish`).set('X-Admin-Key', adminKey).send({ publishedBy: 'e2e-admin' }).expect(201);
    const published = jsonBody<PublishResponse>(publishPost);
    expect(published.rate.status).toBe('PUBLISHED');
    expect(published.rate.computedBlendedMarginBps).not.toBeNull();
    expect(published.rate.computedBlendedMarginBps as number).toBeGreaterThan(0);
    expect(published.marginReadout.hasPrice).toBe(true);
    expect(published.marginReadout.blendedMarginBps).toBeGreaterThan(0);

    // 5. GET the margin readout independently too.
    const readoutGet = await server.get(`/v1/admin/credit/tier-rates/${draft.id}/margin-readout`).set('X-Admin-Key', adminKey).expect(200);
    expect(jsonBody<MarginReadout>(readoutGet).blendedMarginBps).toBeGreaterThan(0);

    // 6. Reconciliation list — 200 + array (empty is fine, no usage_events seeded).
    const reconGet = await server.get('/v1/admin/credit/reconciliation').set('X-Admin-Key', adminKey).expect(200);
    const reconRows = jsonBody<ReconRow[]>(reconGet);
    expect(Array.isArray(reconRows)).toBe(true);
  });

  it('rejects an invalid groupBy with 400', async () => {
    await server.get('/v1/admin/credit/reconciliation').set('X-Admin-Key', adminKey).query({ groupBy: 'not-a-real-group' }).expect(400);
  });

  it('rejects a non-UUID orgId with 400 (not a 500 from Postgres)', async () => {
    await server.get('/v1/admin/credit/reconciliation').set('X-Admin-Key', adminKey).query({ orgId: 'not-a-uuid' }).expect(400);
  });

  it('rejects an unparseable from date with 400 (not a 500 from garbage SQL)', async () => {
    await server.get('/v1/admin/credit/reconciliation').set('X-Admin-Key', adminKey).query({ from: 'notadate' }).expect(400);
  });

  it('a draft of a rate can be listed, edited and deleted, and its version used again; a published one cannot (web-032-02)', async () => {
    const as = <T extends { set(name: string, value: string): T }>(req: T): T => req.set('X-Admin-Key', adminKey);
    const path = '/v1/admin/credit/tier-rates';
    const body = { tierKey: 'SWIFT', version: 'e2e-draft', provider: 'anthropic', modelSlug: 'claude-opus-5-6', inPerCredit: 440, outPerCredit: 88, cacheReadPerCredit: 4400, cacheWritePerCredit: 352 };
    const { id } = jsonBody<TierRateResponse>(await as(server.post(path)).send(body).expect(201));
    expect(jsonBody<{ code: string }>(await as(server.post(path)).send(body).expect(409)).code).toBe('TIER_VERSION_EXISTS');
    expect(jsonBody<{ items: TierRateResponse[] }>(await as(server.get(`${path}/drafts`)).expect(200)).items).toContainEqual(expect.objectContaining({ id, version: 'e2e-draft', status: 'DRAFT' }));

    const patch = (at: string, change: object) => as(server.patch(`${path}/${at}`)).send(change);
    const edited = jsonBody(await patch(id, { inPerCredit: 7, rateChangeNote: null, notifyTenants: true }).expect(200));
    expect(edited).toMatchObject({ ...body, id, inPerCredit: 7, rateChangeNote: null, notifyTenants: true });
    expect(jsonBody(await patch(id, {}).expect(200))).toEqual(edited);
    for (const wrong of [{ inPerCredit: 0 }, { inPerCredit: null }, { marginFloorBps: null }, { notifyTenants: null }, { version: 'other' }, { status: 'PUBLISHED' }]) await patch(id, wrong).expect(400);

    expect(jsonBody(await as(server.delete(`${path}/${id}`)).expect(200))).toEqual({ id, tierKey: body.tierKey, version: body.version });
    await as(server.delete(`${path}/${id}`)).expect(404);
    await patch(id, { inPerCredit: 7 }).expect(404);
    const again = jsonBody<TierRateResponse>(await as(server.post(path)).send(body).expect(201)).id;
    await as(server.post(`${path}/${again}/publish`))
      .send({})
      .expect(201);
    expect(jsonBody<{ code: string }>(await patch(again, { inPerCredit: 7 }).expect(409)).code).toBe('TIER_NOT_A_DRAFT');
    expect(jsonBody<{ code: string }>(await as(server.delete(`${path}/${again}`)).expect(409)).code).toBe('TIER_NOT_A_DRAFT');
    expect(jsonBody<{ items: TierRateResponse[] }>(await as(server.get(`${path}/drafts`)).expect(200)).items.map((r) => r.id)).not.toContain(again);
    await server.get(`${path}/drafts`).expect(401);
    await server.delete(`${path}/${again}`).expect(401);
  });

  it('an edit names the draft that its editor has read, and a second publish is told apart from a wrong one (web-928-02)', async () => {
    const as = <T extends { set(name: string, value: string): T }>(req: T): T => req.set('X-Admin-Key', adminKey);
    // Ten requests a second for each admin key; the tests before have used them.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const path = '/v1/admin/credit/tier-rates';
    const body = { tierKey: 'SWIFT', version: 'e2e-revision', provider: 'anthropic', modelSlug: 'claude-opus-5-6', inPerCredit: 440, outPerCredit: 88, cacheReadPerCredit: 4400, cacheWritePerCredit: 352 };
    const { id } = jsonBody<TierRateResponse>(await as(server.post(path)).send(body).expect(201));
    const edit = (change: object) => as(server.patch(`${path}/${id}`)).send(change);
    expect(jsonBody<object>(await edit({ outPerCredit: 87, expectedRevision: 1 }).expect(200))).toMatchObject({ id, outPerCredit: 87, revision: 2 });
    expect(jsonBody<object>(await edit({ outPerCredit: 1, expectedRevision: 1 }).expect(409))).toMatchObject({ code: 'TIER_DRAFT_CHANGED', current: { id, outPerCredit: 87, revision: 2 } });
    for (const expectedRevision of ['x', null]) {
      await edit({ outPerCredit: 1, expectedRevision }).expect(400);
      await as(server.post(`${path}/${id}/publish`))
        .send({ expectedRevision })
        .expect(400);
    }
    await as(server.post(`${path}/${id}/publish`))
      .send({ expectedRevision: 2 })
      .expect(201);
    expect(
      jsonBody<object>(
        await as(server.post(`${path}/${id}/publish`))
          .send({})
          .expect(409),
      ),
    ).toMatchObject({ code: 'TIER_NOT_A_DRAFT' });
    await new Promise((resolve) => setTimeout(resolve, 1100));
  });

  // roulette 1-3: publisher attribution is SERVER-owned. A publish request that
  // carries a spoofed `publishedBy` in the body must persist the AUTHENTICATED
  // caller's admin-key id, never the body value. We issue a fresh admin key so
  // we know the exact id the guard will resolve (== the issued key's id), then
  // draft+publish with it while spoofing the body. Runs after the peg-setting
  // test above, so CreditPricingService.current() resolves during publish.
  it('persists the authenticated admin-key id as publishedBy, ignoring a spoofed body value', async () => {
    // 1. Issue a fresh admin key — the response gives us its resolved id.
    const issued = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name: 'publisher-attribution-e2e' }).expect(201);
    const publisher = jsonBody<IssuedAdminKeyResponse>(issued);
    expect(publisher.id).toEqual(expect.any(String));

    // 2. Draft a rate with THIS key against the catalog-seeded model.
    const draftPost = await server
      .post('/v1/admin/credit/tier-rates')
      .set('X-Admin-Key', publisher.plaintext)
      .send({
        tierKey: 'SWIFT',
        version: '1.0',
        provider: 'anthropic',
        modelSlug: 'claude-opus-5-6',
        inPerCredit: 440,
        outPerCredit: 88,
        cacheReadPerCredit: 4400,
        cacheWritePerCredit: 352,
      })
      .expect(201);
    const draftId = jsonBody<TierRateResponse>(draftPost).id;

    // 3. Publish it, sending a SPOOFED publishedBy in the body.
    const publishPost = await server.post(`/v1/admin/credit/tier-rates/${draftId}/publish`).set('X-Admin-Key', publisher.plaintext).send({ publishedBy: 'attacker-spoofed-identity' }).expect(201);
    const published = jsonBody<PublishResponse>(publishPost);

    // 4. The persisted attribution is the CALLER's principal, not the body.
    expect(published.rate.publishedBy).toBe(publisher.id);
    expect(published.rate.publishedBy).not.toBe('attacker-spoofed-identity');
  });

  // ── Task 16b: public rate-card + per-org credit balance ───────────────────
  // Runs after the "sets a peg, ... publishes a tier rate" test above, which
  // publishes the DEEP/1.0 rate this section asserts is visible on the
  // client-facing rate card.

  describe('GET /v1/credit/rate-card (public, org OR admin key)', () => {
    it('rejects a request with no auth header (401)', async () => {
      await server.get('/v1/credit/rate-card').expect(401);
    });

    it('returns the published DEEP/1.0 rate to an admin key', async () => {
      const res = await server.get('/v1/credit/rate-card').set('X-Admin-Key', adminKey).expect(200);
      const { items } = jsonBody<{ items: RateCardItem[] }>(res);
      const deep = items.find((r) => r.tierKey === 'DEEP' && r.version === '1.0');
      expect(deep).toBeDefined();
      expect(deep).toEqual({
        tierKey: 'DEEP',
        version: '1.0',
        provider: 'anthropic',
        modelSlug: 'claude-opus-5-6',
        inPerCredit: 440,
        outPerCredit: 88,
        cacheReadPerCredit: 4400,
        cacheWritePerCredit: 352,
      });
    });

    it('returns the same published DEEP/1.0 rate to an org key', async () => {
      const res = await server.get('/v1/credit/rate-card').set('Authorization', `Bearer ${orgAKey}`).expect(200);
      const { items } = jsonBody<{ items: RateCardItem[] }>(res);
      expect(items.some((r) => r.tierKey === 'DEEP' && r.version === '1.0' && r.inPerCredit === 440)).toBe(true);
    });
  });
});
