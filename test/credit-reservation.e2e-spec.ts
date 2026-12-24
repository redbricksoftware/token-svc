// token-svc/test/credit-reservation.e2e-spec.ts
//
// TOK-BUG-002: the atomic credit reserve/release/consume HTTP surface.
//   - POST /v1/admin/organizations/:orgId/credit/reserve  → ReserveCreditResponseDTO (AdminApiKeyGuard)
//   - POST /v1/admin/organizations/:orgId/credit/release  → { released, status }
//   - POST /v1/admin/organizations/:orgId/credit/consume  → { consumed, status }
//
// Proves the over-cap refusal is IN-BAND (200 + canProceed:false, never a 4xx),
// that a held reservation shrinks the effective headroom, and that release frees it.
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Server } from 'node:http';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { ensureCleanDb } from './helpers/ensureCleanDb.js';
import { seedAdminApiKey } from './helpers/seedAdminApiKey.js';
import { jsonBody } from './helpers/jsonBody.js';

jest.setTimeout(240_000);

import supertestFn from 'supertest';

interface ReserveResponse {
  configured: boolean;
  canProceed: boolean;
  reservationId: string | null;
  blockedBy: string | null;
  // FLUX-UX-1: which velocity window bound a refusal; null whenever canProceed.
  boundWindow: string | null;
  billingMode: string;
  allotmentCredits: string;
  grantedCredits: string;
  spentCredits: string;
  heldCredits: string;
  remainingCredits: string;
  overageCapCredits: string | null;
  effectiveLimitCredits: string;
}

describe('Credit reservation HTTP surface (e2e, TOK-BUG-002)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;
  let orgId: string;
  let ds: DataSource;

  const reserveUrl = () => `/v1/admin/organizations/${orgId}/credit/reserve`;
  const releaseUrl = () => `/v1/admin/organizations/${orgId}/credit/release`;
  const consumeUrl = () => `/v1/admin/organizations/${orgId}/credit/consume`;

  beforeAll(async () => {
    await ensureCleanDb();

    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);
    ds = app.get(DataSource);

    adminKey = await seedAdminApiKey();

    const orgPost = await server.post('/v1/admin/organizations').set('X-Admin-Key', adminKey).send({ name: 'Credit Reservation Org' }).expect(201);
    orgId = jsonBody<{ id: string }>(orgPost).id;

    // PREPAID allotment 100, granted with the terms → effective limit 100.
    await server.patch(`/v1/admin/organizations/${orgId}/credit/policy`).set('X-Admin-Key', adminKey).send({ billingMode: 'PREPAID', billingPeriod: 'MONTHLY', allotmentCredits: '100' }).expect(200);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('rejects reserve with no X-Admin-Key (401)', async () => {
    await server.post(reserveUrl()).send({ amountCreditsMicro: '10000000' }).expect(401);
  });

  it('rejects a non-numeric amountCreditsMicro (400 — class-validator)', async () => {
    await server.post(reserveUrl()).set('X-Admin-Key', adminKey).send({ amountCreditsMicro: 'not-a-number' }).expect(400);
  });

  it('rejects a ZERO amountCreditsMicro (400) — @IsNumberString alone accepts "0", and an empty hold burns the idempotency key', async () => {
    await server.post(reserveUrl()).set('X-Admin-Key', adminKey).send({ amountCreditsMicro: '0' }).expect(400);
    await server.post(reserveUrl()).set('X-Admin-Key', adminKey).send({ amountCreditsMicro: '000' }).expect(400);
    // Negative control: the smallest POSITIVE amount is still accepted, so the
    // rule above is "reject zero", not "reject small". Released again so the
    // shared org's ledger is exactly where the later tests expect it.
    const ok = await server.post(reserveUrl()).set('X-Admin-Key', adminKey).send({ amountCreditsMicro: '1' }).expect(200);
    const held = jsonBody<ReserveResponse>(ok);
    expect(held.canProceed).toBe(true);
    await server.post(releaseUrl()).set('X-Admin-Key', adminKey).send({ reservationId: held.reservationId }).expect(200);
  });

  it('reserve → run-over-cap → release: the whole atomic lifecycle', async () => {
    // 1. Reserve 40 credits under the 100 cap → granted.
    const first = await server.post(reserveUrl()).set('X-Admin-Key', adminKey).send({ amountCreditsMicro: '40000000' }).expect(200);
    const a = jsonBody<ReserveResponse>(first);
    expect(a.canProceed).toBe(true);
    expect(typeof a.reservationId).toBe('string');
    expect(a.heldCredits).toBe('40');
    expect(a.remainingCredits).toBe('60');
    // bigint-derived fields are strings on the wire.
    for (const f of ['allotmentCredits', 'grantedCredits', 'spentCredits', 'heldCredits', 'remainingCredits', 'effectiveLimitCredits'] as const) {
      expect(typeof a[f]).toBe('string');
    }

    // 2. Reserve 70 more → 40 held + 70 > 100 → IN-BAND refusal (200, not 4xx).
    const second = await server.post(reserveUrl()).set('X-Admin-Key', adminKey).send({ amountCreditsMicro: '70000000' }).expect(200);
    const b = jsonBody<ReserveResponse>(second);
    expect(b.canProceed).toBe(false);
    expect(b.reservationId).toBeNull();
    expect(b.blockedBy).toBe('CREDITS');

    // 3. Release the first hold → capacity freed.
    const rel = await server.post(releaseUrl()).set('X-Admin-Key', adminKey).send({ reservationId: a.reservationId }).expect(200);
    expect(jsonBody<{ released: boolean; status: string }>(rel)).toEqual({ released: true, status: 'released' });

    // 4. Now the 70-credit reserve fits.
    const third = await server.post(reserveUrl()).set('X-Admin-Key', adminKey).send({ amountCreditsMicro: '70000000' }).expect(200);
    const c = jsonBody<ReserveResponse>(third);
    expect(c.canProceed).toBe(true);
    expect(c.heldCredits).toBe('70');

    // 5. Consume it (the run actually charged) → the hold stops counting.
    const con = await server.post(consumeUrl()).set('X-Admin-Key', adminKey).send({ reservationId: c.reservationId }).expect(200);
    expect(jsonBody<{ consumed: boolean; status: string }>(con)).toEqual({ consumed: true, status: 'consumed' });

    // 6. A fresh 100-credit reserve now fits again (0 held after consume).
    const fourth = await server.post(reserveUrl()).set('X-Admin-Key', adminKey).send({ amountCreditsMicro: '100000000' }).expect(200);
    expect(jsonBody<ReserveResponse>(fourth).canProceed).toBe(true);
  });

  /**
   * TOK-BUG-038 — the credit-side analogue of TOK-BUG-007. Nothing netted a
   * CREDIT hold against the caller's own recorded spend: from the moment the
   * usage event landed until svc separately called POST /credit/consume,
   * spentMicro + heldMicro counted the same spend TWICE, and every concurrent
   * reserve for the org was gated against that inflated figure. Conservative
   * (false-deny, not overshoot) — but an org near its allotment could be refused
   * admission by its own just-charged run.
   */
  it('recording usage with creditReservationId consumes the hold in the same txn — the org is not gated against its own just-charged run', async () => {
    // Publish the economic rate the charge bills against (the peg is append-only,
    // so re-asserting the same value is safe alongside other e2e files).
    await server.post('/v1/admin/credit/peg').set('X-Admin-Key', adminKey).send({ creditValueMicroCents: '990000', effectiveFrom: '2020-01-01T00:00:00.000Z', createdBy: 'e2e-test' }).expect(201);
    const rateDraft = await server
      .post('/v1/admin/credit/tier-rates')
      .set('X-Admin-Key', adminKey)
      .send({ tierKey: 'FOCUS', version: 'netout-1.0', provider: 'anthropic', modelSlug: 'claude-opus-5-6', inPerCredit: 440, outPerCredit: 88, cacheReadPerCredit: 4400, cacheWritePerCredit: 352 })
      .expect(201);
    await server
      .post(`/v1/admin/credit/tier-rates/${jsonBody<{ id: string }>(rateDraft).id}/publish`)
      .set('X-Admin-Key', adminKey)
      .send({ publishedBy: 'e2e-admin' })
      .expect(201);

    /** A fresh PREPAID org with a 100-credit allotment. */
    const makeOrg = async (label: string): Promise<string> => {
      const post = await server
        .post('/v1/admin/organizations')
        .set('X-Admin-Key', adminKey)
        .send({ name: `Credit Net-Out ${label}` })
        .expect(201);
      const id = jsonBody<{ id: string }>(post).id;
      await server.patch(`/v1/admin/organizations/${id}/credit/policy`).set('X-Admin-Key', adminKey).send({ billingMode: 'PREPAID', billingPeriod: 'MONTHLY', allotmentCredits: '100' }).expect(200);
      return id;
    };
    const reserveFor = (id: string, micro: string) => server.post(`/v1/admin/organizations/${id}/credit/reserve`).set('X-Admin-Key', adminKey).send({ amountCreditsMicro: micro }).expect(200);
    const heldMicro = async (id: string): Promise<bigint> => {
      const rows: Array<{ sum: string }> = await ds.query(`SELECT COALESCE(SUM(amount_credits_micro),0)::text AS sum FROM credit_reservations WHERE org_id = $1 AND status = 'held'`, [id]);
      return BigInt(rows[0].sum);
    };
    // inPerCredit=440 is tokens PER credit: 4_400 input tokens = 10 credits.
    const charge = (id: string, extra: Record<string, unknown> = {}) =>
      server
        .post('/v1/admin/usage')
        .set('X-Admin-Key', adminKey)
        .send({ orgId: id, name: 'agent', occurredAt: new Date().toISOString(), llm: 'anthropic', model: 'claude-opus-5-6', inputTokens: '4400', outputTokens: '0', providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: 'netout-1.0', ...extra })
        .expect(201);

    // Two identical orgs. Each holds 60 credits for a run, then that run charges
    // 10. The ONLY difference is whether the charge names its own hold.
    const [without, withHandle] = [await makeOrg('A'), await makeOrg('B')];
    const holdA = jsonBody<ReserveResponse>(await reserveFor(without, '60000000'));
    const holdB = jsonBody<ReserveResponse>(await reserveFor(withHandle, '60000000'));
    expect(holdA.heldCredits).toBe('60');
    expect(holdB.heldCredits).toBe('60');

    await charge(without);
    await charge(withHandle, { creditReservationId: holdB.reservationId });

    // A: the run's 10 credits are now recorded as spend AND its 60-credit hold
    // still stands — the same spend counted twice until a separate /credit/consume.
    expect(await heldMicro(without)).toBe(60_000_000n);
    // B: consumed inside the record txn, so nothing is double-counted.
    expect(await heldMicro(withHandle)).toBe(0n);
    const status: Array<{ status: string }> = await ds.query(`SELECT status FROM credit_reservations WHERE id = $1`, [holdB.reservationId]);
    expect(status[0].status).toBe('consumed');

    // The user-visible consequence: both orgs have genuinely spent 10 of 100, so
    // 90 is free. A is refused a 50-credit run by its OWN just-charged one
    // (10 spent + 60 stale held + 50 > 100); B is admitted.
    expect(jsonBody<ReserveResponse>(await reserveFor(without, '50000000')).canProceed).toBe(false);
    expect(jsonBody<ReserveResponse>(await reserveFor(withHandle, '50000000')).canProceed).toBe(true);
  });

  it('idempotent reserve: the same idempotencyKey returns the original reservation', async () => {
    // Own org — the shared org above carries leftover holds from the lifecycle test.
    const orgPost = await server.post('/v1/admin/organizations').set('X-Admin-Key', adminKey).send({ name: 'Credit Reservation Idem Org' }).expect(201);
    const idemOrgId = jsonBody<{ id: string }>(orgPost).id;
    await server.patch(`/v1/admin/organizations/${idemOrgId}/credit/policy`).set('X-Admin-Key', adminKey).send({ billingMode: 'PREPAID', billingPeriod: 'MONTHLY', allotmentCredits: '100' }).expect(200);

    const key = 'e2e-idem-key';
    const url = `/v1/admin/organizations/${idemOrgId}/credit/reserve`;
    const r1 = await server.post(url).set('X-Admin-Key', adminKey).send({ amountCreditsMicro: '10000000', idempotencyKey: key }).expect(200);
    const r2 = await server.post(url).set('X-Admin-Key', adminKey).send({ amountCreditsMicro: '10000000', idempotencyKey: key }).expect(200);
    const b1 = jsonBody<ReserveResponse>(r1);
    const b2 = jsonBody<ReserveResponse>(r2);
    expect(b1.canProceed).toBe(true);
    expect(b2.canProceed).toBe(true);
    expect(b1.reservationId).toBe(b2.reservationId);
    // Held once despite two calls.
    expect(b2.heldCredits).toBe('10');
  });
});
