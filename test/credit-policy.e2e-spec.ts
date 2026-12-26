// token-svc/test/credit-policy.e2e-spec.ts
//
// Flux D Task 6: token-svc credit controllers.
//   - POST /v1/admin/organizations/:orgId/credit/check  → CreditVerdictDTO (AdminApiKeyGuard)
//   - GET  /v1/admin/organizations/:orgId/credit/policy → CreditPolicyDTO
//   - PATCH /v1/admin/organizations/:orgId/credit/policy → CreditPolicyDTO (body UpdateCreditPolicyDTO)
//   - GET  /v1/organizations/:orgId/credit/balance       → CreditVerdictDTO (org OR admin key)
//
// The last route supersedes the narrower CreditBalanceDTO-shaped route that
// used to live at this exact path (OrgCreditBalanceController, Task 16b) —
// see credit.e2e-spec.ts's header comment for the retirement note. This spec
// owns that path's coverage from here on, asserting the richer
// CreditVerdictDTO shape (canProceed/blockedBy/configured, period-scoped
// remainingCredits) instead of the old 4-field balance shape.
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Server } from 'node:http';
import { DataSource } from 'typeorm';
import { runAsAdmin } from '../src/db/rls/rls-context.js';
import { ENTITIES } from '../src/data-source.js';
import { PeriodCloseService } from '../src/credit-policy/services/period-close.service.js';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { Model } from '../src/catalog/entities/model.entity.js';
import { ModelPrice } from '../src/catalog/entities/model-price.entity.js';
import { UsageEvent } from '../src/usage/entities/usage-event.entity.js';
import { ensureCleanDb } from './helpers/ensureCleanDb.js';
import { seedAdminApiKey } from './helpers/seedAdminApiKey.js';
import { jsonBody } from './helpers/jsonBody.js';

jest.setTimeout(240_000);

import supertestFn from 'supertest';

interface CreditVerdictResponse {
  configured: boolean;
  canProceed: boolean;
  blockedBy: string | null;
  // FLUX-UX-1: which velocity window bound the refusal (null whenever the org
  // can proceed, and for a BILLING block — see CreditGateService's boundWindow).
  boundWindow: string | null;
  billingMode: string;
  allotmentCredits: string;
  grantedCredits: string;
  spentCredits: string;
  remainingCredits: string;
  overageCapCredits: string | null;
  effectiveLimitCredits: string;
}

interface CreditPolicyResponse {
  orgId: string;
  billingMode: string;
  billingPeriod: string;
  allotmentCredits: string;
  overageCapCredits: string | null;
  rolloverPercent: number;
  thresholdPercents: number[];
  negotiatedOverageRateMicroCents: string | null;
  // FLUX-UX-1 velocity caps — org-facing, never feed effectiveLimitCredits.
  dailyCutoffCredits: string | null;
  weeklyCutoffCredits: string | null;
  dailyWarningCredits: string | null;
  weeklyWarningCredits: string | null;
  termsEffectiveAt: string | null;
}

/** Every velocity cap unset — the default every org in this spec starts from. */
const NO_VELOCITY_CAPS = {
  dailyCutoffCredits: null,
  weeklyCutoffCredits: null,
  dailyWarningCredits: null,
  weeklyWarningCredits: null,
} as const;

interface IssuedOrgKeyResponse {
  id: string;
  name: string;
  prefix: string;
  plaintext: string;
}

describe('Credit policy + verdict HTTP surface (e2e, Flux D Task 6)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;
  let orgId: string;
  let orgKey: string;
  let otherOrgId: string;
  let otherOrgKey: string;

  beforeAll(async () => {
    await ensureCleanDb();

    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);

    adminKey = await seedAdminApiKey();

    const orgPost = await server.post('/v1/admin/organizations').set('X-Admin-Key', adminKey).send({ name: 'Credit Policy Org' }).expect(201);
    orgId = jsonBody<{ id: string }>(orgPost).id;
    const orgKeyPost = await server.post(`/v1/admin/organizations/${orgId}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'credit-policy-e2e-key' }).expect(201);
    orgKey = jsonBody<IssuedOrgKeyResponse>(orgKeyPost).plaintext;

    const otherOrgPost = await server.post('/v1/admin/organizations').set('X-Admin-Key', adminKey).send({ name: 'Credit Policy Other Org' }).expect(201);
    otherOrgId = jsonBody<{ id: string }>(otherOrgPost).id;
    const otherOrgKeyPost = await server.post(`/v1/admin/organizations/${otherOrgId}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'credit-policy-e2e-key-b' }).expect(201);
    otherOrgKey = jsonBody<IssuedOrgKeyResponse>(otherOrgKeyPost).plaintext;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('rejects admin credit/check with no X-Admin-Key (401)', async () => {
    await server.post(`/v1/admin/organizations/${orgId}/credit/check`).expect(401);
  });

  it('rejects admin credit/policy GET with no X-Admin-Key (401)', async () => {
    await server.get(`/v1/admin/organizations/${orgId}/credit/policy`).expect(401);
  });

  it('rejects org credit/balance with no auth header (401)', async () => {
    await server.get(`/v1/organizations/${orgId}/credit/balance`).expect(401);
  });

  it('unconfigured org: admin credit/check reports configured=false, canProceed=true, defaults for policy fields', async () => {
    const res = await server.post(`/v1/admin/organizations/${otherOrgId}/credit/check`).set('X-Admin-Key', adminKey).send({}).expect(200);
    expect(jsonBody<CreditVerdictResponse>(res)).toEqual({
      configured: false,
      canProceed: true,
      blockedBy: null,
      boundWindow: null,
      softCapExceeded: false,
      warnings: [],
      billingMode: 'PREPAID',
      allotmentCredits: '0',
      grantedCredits: '0',
      spentCredits: '0',
      remainingCredits: '0',
      overageCapCredits: null,
      effectiveLimitCredits: '0',
    });
  });

  it('GET credit/policy on an unconfigured org returns the built-in default row', async () => {
    const res = await server.get(`/v1/admin/organizations/${otherOrgId}/credit/policy`).set('X-Admin-Key', adminKey).expect(200);
    expect(jsonBody<CreditPolicyResponse>(res)).toMatchObject({
      orgId: otherOrgId,
      billingMode: 'PREPAID',
      billingPeriod: 'MONTHLY',
      allotmentCredits: '0',
      overageCapCredits: null,
      rolloverPercent: 0,
      thresholdPercents: [80, 95],
      negotiatedOverageRateMicroCents: null,
      ...NO_VELOCITY_CAPS,
      termsEffectiveAt: null,
    });
  });

  it('seeds a policy (via PATCH), which grants its allotment, + one usage row, then admin credit/check, ' + 'GET credit/policy, and org GET credit/balance all agree on the same verdict/policy', async () => {
    // 1. PATCH the policy — exercises the write surface (thresholds + allotment + billing mode/period).
    const patchRes = await server
      .patch(`/v1/admin/organizations/${orgId}/credit/policy`)
      .set('X-Admin-Key', adminKey)
      .send({ billingMode: 'PREPAID', billingPeriod: 'MONTHLY', allotmentCredits: '100', thresholdPercents: [50, 90] })
      .expect(200);
    const patched = jsonBody<CreditPolicyResponse>(patchRes);
    expect(patched).toMatchObject({
      orgId,
      billingMode: 'PREPAID',
      billingPeriod: 'MONTHLY',
      allotmentCredits: '100',
      overageCapCredits: null,
      rolloverPercent: 0,
      thresholdPercents: [50, 90],
      negotiatedOverageRateMicroCents: null,
      ...NO_VELOCITY_CAPS,
      termsEffectiveAt: null,
      outagePolicy: 'FAIL_CLOSED',
      degradedCapCreditsMicro: null,
    });

    // 3. GET the policy back — a partial merge must not have clobbered anything (there was
    // nothing else to clobber here, but this proves the read path matches the write path).
    const getRes = await server.get(`/v1/admin/organizations/${orgId}/credit/policy`).set('X-Admin-Key', adminKey).expect(200);
    expect(jsonBody<CreditPolicyResponse>(getRes)).toEqual(patched);

    // 4. A second PATCH touching only rolloverPercent must NOT reset thresholdPercents/allotment
    // (CreditPolicyService.upsert's partial-merge contract, Task 4).
    const secondPatchRes = await server.patch(`/v1/admin/organizations/${orgId}/credit/policy`).set('X-Admin-Key', adminKey).send({ rolloverPercent: 10 }).expect(200);
    expect(jsonBody<CreditPolicyResponse>(secondPatchRes)).toEqual({ ...patched, rolloverPercent: 10 });

    // 5. Seed one usage row spending 30 credits this period (full FK chain: reuse the
    // migration-seeded anthropic/claude-opus-5-6 model + price, same pattern as
    // credit-gate.service.int-spec.ts).
    const ds = app.get(DataSource);
    const model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
    const modelPrice = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });
    const usageRepo = ds.getRepository(UsageEvent);
    await runAsAdmin(() =>
      usageRepo.save(
        usageRepo.create({
          orgId,
          billingOrgId: orgId,
          occurredAt: new Date(),
          name: 'agent',
          description: null,
          modelId: model.id,
          modelPriceId: modelPrice.id,
          inputTokens: 100n,
          outputTokens: 50n,
          cacheWriteTokens: 0n,
          cacheReadTokens: 0n,
          costCents: 10n,
          idempotencyKey: null,
          metadata: null,
          creditsChargedMicro: 30_000_000n,
          billable: true,
        }),
      ),
    );

    // 6. Admin POST credit/check — the verdict CreditGateService.creditVerdict computes.
    const checkRes = await server.post(`/v1/admin/organizations/${orgId}/credit/check`).set('X-Admin-Key', adminKey).send({}).expect(200);
    const verdict = jsonBody<CreditVerdictResponse>(checkRes);
    expect(verdict).toEqual({
      configured: true,
      canProceed: true,
      blockedBy: null,
      boundWindow: null,
      softCapExceeded: false,
      warnings: [],
      billingMode: 'PREPAID',
      allotmentCredits: '100',
      grantedCredits: '100',
      spentCredits: '30',
      remainingCredits: '70',
      overageCapCredits: null,
      effectiveLimitCredits: '100',
    });
    // bigint-derived fields must be JS strings on the wire (a raw bigint would throw in
    // JSON.stringify if it ever reached the response unconverted).
    for (const field of ['allotmentCredits', 'grantedCredits', 'spentCredits', 'remainingCredits', 'effectiveLimitCredits'] as const) {
      expect(typeof verdict[field]).toBe('string');
    }

    // 7. Org GET credit/balance returns the SAME verdict (same underlying CreditGateService call).
    const balRes = await server.get(`/v1/organizations/${orgId}/credit/balance`).set('Authorization', `Bearer ${orgKey}`).expect(200);
    expect(jsonBody<CreditVerdictResponse>(balRes)).toEqual(verdict);
  });

  // The remaining tests run AFTER the seeding test above and depend on its state
  // (org `orgId` has a configured policy + grant + usage row).

  it("an admin key may also read org's credit/balance", async () => {
    const res = await server.get(`/v1/organizations/${orgId}/credit/balance`).set('X-Admin-Key', adminKey).expect(200);
    expect(jsonBody<CreditVerdictResponse>(res).remainingCredits).toBe('70');
  });

  it("an ORG key reading a DIFFERENT org's credit/balance is rejected 403 (cross-org IDOR guard)", async () => {
    await server.get(`/v1/organizations/${otherOrgId}/credit/balance`).set('Authorization', `Bearer ${orgKey}`).expect(403);
    await server.get(`/v1/organizations/${orgId}/credit/balance`).set('Authorization', `Bearer ${otherOrgKey}`).expect(403);
  });

  it('an ORG key reading its OWN credit/balance with a non-canonical-case (UPPERCASE) UUID in the path → 200, not a spurious 403', async () => {
    const res = await server.get(`/v1/organizations/${orgId.toUpperCase()}/credit/balance`).set('Authorization', `Bearer ${orgKey}`).expect(200);
    expect(jsonBody<CreditVerdictResponse>(res).remainingCredits).toBe('70');
  });

  it('org GET credit/balance is PERIOD-SCOPED, not lifetime: spend dated in a PRIOR billing period does not ' + 'reduce remainingCredits — the deliberate semantic change from the retired lifetime-scoped balance route', async () => {
    // Isolated org (own beforeAll-independent setup) so this test's assertions aren't
    // entangled with the shared `orgId` state the other tests build up.
    const orgPost = await server.post('/v1/admin/organizations').set('X-Admin-Key', adminKey).send({ name: 'Credit Period-Scope Org' }).expect(201);
    const periodOrgId = jsonBody<{ id: string }>(orgPost).id;
    const orgKeyPost = await server.post(`/v1/admin/organizations/${periodOrgId}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'credit-period-scope-e2e-key' }).expect(201);
    const periodOrgKey = jsonBody<IssuedOrgKeyResponse>(orgKeyPost).plaintext;

    await server.patch(`/v1/admin/organizations/${periodOrgId}/credit/policy`).set('X-Admin-Key', adminKey).send({ billingMode: 'PREPAID', billingPeriod: 'MONTHLY', allotmentCredits: '100' }).expect(200);

    // Seed a usage row dated in a PAST billing period (2020) spending 90 of the 100 credits.
    // The RETIRED OrgCreditBalanceController computed remainingCredits from
    // CreditLedgerService.remainingCredits — lifetime spend, no period boundary — so this row
    // would have reduced that route's balance to 10. This route now goes through
    // CreditGateService.creditVerdict, which scopes spend to the CURRENT
    // [periodStart, periodEnd) window (Task 2's resolveBillingPeriod); a 2020 row falls
    // outside it and must not count.
    const ds = app.get(DataSource);
    const model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
    const modelPrice = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });
    const usageRepo = ds.getRepository(UsageEvent);
    await runAsAdmin(() =>
      usageRepo.save(
        usageRepo.create({
          orgId: periodOrgId,
          billingOrgId: periodOrgId,
          occurredAt: new Date('2020-01-15T00:00:00.000Z'),
          name: 'agent',
          description: null,
          modelId: model.id,
          modelPriceId: modelPrice.id,
          inputTokens: 100n,
          outputTokens: 50n,
          cacheWriteTokens: 0n,
          cacheReadTokens: 0n,
          costCents: 10n,
          idempotencyKey: null,
          metadata: null,
          creditsChargedMicro: 90_000_000n,
          billable: true,
        }),
      ),
    );

    const res = await server.get(`/v1/organizations/${periodOrgId}/credit/balance`).set('Authorization', `Bearer ${periodOrgKey}`).expect(200);
    const balance = jsonBody<CreditVerdictResponse>(res);
    expect(balance.spentCredits).toBe('0'); // the 2020 spend falls outside the current period window
    expect(balance.remainingCredits).toBe('100'); // full allotment — NOT 100 - 90 = "10", the old lifetime-scoped answer
  });

  it('rejects an org key on the admin credit/check route (401 — X-Admin-Key required, Authorization Bearer is not accepted)', async () => {
    await server.post(`/v1/admin/organizations/${orgId}/credit/check`).set('Authorization', `Bearer ${orgKey}`).expect(401);
  });

  it('rejects an org key on the admin credit/policy PATCH route (401)', async () => {
    await server.patch(`/v1/admin/organizations/${orgId}/credit/policy`).set('Authorization', `Bearer ${orgKey}`).send({ rolloverPercent: 5 }).expect(401);
  });

  it('PATCH credit/policy rejects an out-of-range thresholdPercents entry (400 — class-validator, not silently clamped)', async () => {
    await server
      .patch(`/v1/admin/organizations/${orgId}/credit/policy`)
      .set('X-Admin-Key', adminKey)
      .send({ thresholdPercents: [0, 150] })
      .expect(400);
  });

  it('PATCH credit/policy rejects a non-numeric allotmentCredits string (400)', async () => {
    await server.patch(`/v1/admin/organizations/${orgId}/credit/policy`).set('X-Admin-Key', adminKey).send({ allotmentCredits: 'not-a-number' }).expect(400);
  });

  it('PUT credit/metering lifts the limit and puts it back, for an admin key with a reason only', async () => {
    const path = `/v1/admin/organizations/${orgId}/credit`;
    const configured = async (): Promise<boolean> => jsonBody<CreditVerdictResponse>(await server.post(`${path}/check`).set('X-Admin-Key', adminKey).send({}).expect(200)).configured;
    await server.put(`${path}/metering`).set('Authorization', `Bearer ${orgKey}`).send({ metered: false, reason: 'x' }).expect(401);
    await server.put(`${path}/metering`).set('X-Admin-Key', adminKey).send({ metered: false }).expect(400);
    expect(await configured()).toBe(true);

    const lifted = await server.put(`${path}/metering`).set('X-Admin-Key', adminKey).send({ metered: false, reason: 'pilot' }).expect(200);
    expect(lifted.body).toEqual({ metered: false, changed: true });
    expect(await configured()).toBe(false);

    await server.put(`${path}/metering`).set('X-Admin-Key', adminKey).send({ metered: true, reason: 'pilot over' }).expect(200);
    expect(await configured()).toBe(true);
    const audit = await runAsAdmin(() => app.get(DataSource).query<Array<{ by: string }>>(`SELECT changed_by AS by FROM credit_metering_changes WHERE org_id = $1`, [orgId]));
    expect(audit).toHaveLength(2);
    expect(audit[0].by).toMatch(/^[0-9a-f-]{36}$/); // the admin key's id
  });

  // Nest loads only the entities some module registers, so one that is merely in the
  // migration data source fails at its first use. The int specs do not notice that.
  it('the running app knows every entity it uses', () => {
    // tables kept from the retired cents alerts, plus CreditOverage (Stripe invoicing is stripped in standalone)
    const unused = ['AlertDeliveryLog', 'AlertState', 'OrgAlertConfig', 'CreditOverage'];
    const loaded = new Set(app.get(DataSource).entityMetadatas.map((m) => m.target));
    expect(ENTITIES.filter((e) => !loaded.has(e)).map((e) => (e as { name: string }).name)).toEqual(unused);
  });

  it('the running app closes a period and records its overage', async () => {
    const post = await server.post('/v1/admin/organizations').set('X-Admin-Key', adminKey).send({ name: 'Period Close Org' }).expect(201);
    const id = jsonBody<{ id: string }>(post).id;
    await server.patch(`/v1/admin/organizations/${id}/credit/policy`).set('X-Admin-Key', adminKey).send({ billingMode: 'POSTPAID', allotmentCredits: '100' }).expect(200);
    await runAsAdmin(() =>
      app.get(DataSource).query(
        `INSERT INTO usage_events (org_id, billing_org_id, occurred_at, name, model_id, model_price_id, input_tokens, output_tokens, cost_cents, credits_charged_micro, billable)
         SELECT $1, $1, now(), 'spend', m.id, p.id, 1, 0, 130, 130000000, true
           FROM models m JOIN model_prices p ON p.model_id = m.id AND p.effective_to IS NULL
          WHERE m.slug = 'claude-sonnet-5-6' LIMIT 1`,
        [id],
      ),
    );
    const closed = await runAsAdmin(() => app.get(PeriodCloseService).closeThrough(id, new Date(Date.now() + 32 * 86_400_000)));
    expect(closed[0]).toMatchObject({ allotmentCredits: 100n, periodSpentCredits: 130n, overageCredits: 30n });
  });
});
