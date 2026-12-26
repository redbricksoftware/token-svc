import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Server } from 'node:http';
import supertestFn from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { jsonBody } from '../helpers/jsonBody.js';
import { seedAdminApiKey } from '../helpers/seedAdminApiKey.js';

jest.setTimeout(240_000);

describe('Plans, Entitlements, Rate Card Commitments & Meter Analytics (e2e)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;

  beforeAll(async () => {
    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);
    adminKey = await seedAdminApiKey();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('supports free-tier/min-max rate cards, reusable plans with materialized defaults, unified entitlements, and meter analytics', async () => {
    const suffix = Date.now().toString(36);
    const meterSlug = `api-w5-${suffix}`;
    const planSlug = `pro-w5-${suffix}`;

    // 1. Create org + API key
    let res = await server
      .post('/v1/admin/organizations')
      .set('X-Admin-Key', adminKey)
      .send({ name: `PlanOrg-${suffix}` });
    expect(res.status).toBe(201);
    const orgId = jsonBody<{ id: string }>(res).id;

    res = await server
      .post(`/v1/admin/organizations/${orgId}/api-keys`)
      .set('X-Admin-Key', adminKey)
      .send({ name: 'primary' });
    expect(res.status).toBe(201);
    const orgKey = jsonBody<{ plaintext: string }>(res).plaintext;

    // 2. Create meter + rate card with included free units + min/max commitment
    res = await server
      .post('/v1/admin/meters')
      .set('X-Admin-Key', adminKey)
      .send({ slug: meterSlug, displayName: 'API Calls', unit: 'call', aggregation: 'SUM' });
    expect(res.status).toBe(201);
    const meterId = jsonBody<{ id: string }>(res).id;

    res = await server
      .post(`/v1/admin/meters/${meterId}/rate-cards`)
      .set('X-Admin-Key', adminKey)
      .send({
        version: '1.0',
        pricingModel: 'PER_UNIT',
        unitPriceMicroCents: '100000000', // $1/unit
        includedQuantity: '10',
        minimumChargeCents: '500', // $5 min
        maximumChargeCents: '2000', // $20 max
        effectiveFrom: '2026-01-01T00:00:00.000Z',
      });
    expect(res.status).toBe(201);
    const cardId = jsonBody<{ id: string }>(res).id;

    res = await server
      .post(`/v1/admin/meters/rate-cards/${cardId}/publish`)
      .set('X-Admin-Key', adminKey);
    expect(res.status).toBe(201);

    // Simulate under free tier (floored to $5) and over ceiling (capped to $20)
    res = await server
      .post(`/v1/admin/meters/rate-cards/${cardId}/simulate`)
      .set('X-Admin-Key', adminKey)
      .send({ quantity: '4' });
    expect(res.status).toBe(201);
    expect(jsonBody<{ billableQuantityDecimal: string; totalCents: string }>(res)).toMatchObject({
      billableQuantityDecimal: '0',
      totalCents: '500',
    });

    res = await server
      .post(`/v1/admin/meters/rate-cards/${cardId}/simulate`)
      .set('X-Admin-Key', adminKey)
      .send({ quantity: '100' });
    expect(res.status).toBe(201);
    expect(jsonBody<{ billableQuantityDecimal: string; totalCents: string }>(res)).toMatchObject({
      billableQuantityDecimal: '90',
      totalCents: '2000',
    });

    // Zero-usage period still bills $5 minimum charge in rating-summary
    res = await server
      .get(`/v1/admin/organizations/${orgId}/rating-summary?from=2026-02-01T00:00:00.000Z&to=2026-03-01T00:00:00.000Z`)
      .set('X-Admin-Key', adminKey);
    expect(res.status).toBe(200);
    expect(jsonBody<{ totalCents: string }>(res).totalCents).toBe('500');

    // 3. Create reusable Plan bundling credit policy, base fee, meter cap, and entitlements
    res = await server
      .post('/v1/admin/plans')
      .set('X-Admin-Key', adminKey)
      .send({
        slug: planSlug,
        name: 'Pro Plan',
        creditPolicyDefaults: {
          billingMode: 'PREPAID',
          billingPeriod: 'MONTHLY',
          allotmentCredits: '5000',
        },
        feeDefaults: [
          {
            kind: 'BASE_FEE',
            cadence: 'MONTHLY',
            sku: `base-${suffix}`,
            name: 'Platform Base Fee',
            amountCents: '9900',
          },
        ],
        meterCapDefaults: [
          {
            meterSlug,
            window: 'MONTH',
            softCap: '50',
            hardCap: '100',
            thresholdPercents: [80],
            enforceHardCap: false,
          },
        ],
        entitlements: { sso: true, maxSeats: 25 },
      });
    expect(res.status).toBe(201);
    const planId = jsonBody<{ id: string }>(res).id;

    // 4. Assign plan to org with overrides + materialized defaults
    res = await server
      .put(`/v1/admin/organizations/${orgId}/plan`)
      .set('X-Admin-Key', adminKey)
      .send({
        planSlug,
        applyDefaults: true,
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        entitlementOverrides: { maxSeats: 50 },
      });
    expect(res.status).toBe(200);
    expect(jsonBody<{ plan: { slug: string } }>(res).plan.slug).toBe(planSlug);

    // Deleting an assigned plan fails with 409
    res = await server.delete(`/v1/admin/plans/${planId}`).set('X-Admin-Key', adminKey);
    expect(res.status).toBe(409);

    // 5. Record meter events with dimensions in the current month
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const eventTime = new Date(Math.max(monthStart.getTime() + 1_000, now.getTime() - 60_000)).toISOString();

    res = await server
      .post('/v1/meter-events/batch')
      .set('Authorization', `Bearer ${orgKey}`)
      .send({
        events: [
          { meterSlug, occurredAt: eventTime, quantity: '15', subjectId: 'user-a', dimensions: { region: 'us-east' } },
          { meterSlug, occurredAt: eventTime, quantity: '10', subjectId: 'user-b', dimensions: { region: 'eu-west' } },
        ],
      });
    expect(res.status).toBe(201);

    // 6. Org-key GET /v1/entitlements returns merged entitlements, live meter cap utilization, and credits
    res = await server.get('/v1/entitlements').set('Authorization', `Bearer ${orgKey}`);
    expect(res.status).toBe(200);
    const snap = jsonBody<{
      plan: { slug: string } | null;
      entitlements: Record<string, unknown>;
      meterCaps: Array<{ meterSlug: string; usedDecimal: string; hardCapDecimal: string; utilizationPercent: number }>;
      credits: { allotmentCredits: string };
    }>(res);
    expect(snap.plan?.slug).toBe(planSlug);
    expect(snap.entitlements).toEqual({ sso: true, maxSeats: 50 });
    expect(snap.credits.allotmentCredits).toBe('5000');
    const capRow = snap.meterCaps.find((c) => c.meterSlug === meterSlug);
    expect(capRow).toMatchObject({ usedDecimal: '25', hardCapDecimal: '100', utilizationPercent: 25 });

    // 7. Org-key meter usage summary + breakdown & admin cross-org rating summary
    const fromIso = monthStart.toISOString();
    const toIso = nextMonthStart.toISOString();

    res = await server
      .get(`/v1/meter-usage/summary?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}`)
      .set('Authorization', `Bearer ${orgKey}`);
    expect(res.status).toBe(200);
    // 25 units - 10 free = 15 billable ($15 = 1500c) + $99 base fee (9900c) = 11400c
    expect(jsonBody<{ totalCents: string }>(res).totalCents).toBe('11400');

    res = await server
      .get(
        `/v1/meter-usage/breakdown?meterSlug=${encodeURIComponent(meterSlug)}&from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&granularity=day&groupBy=region`,
      )
      .set('Authorization', `Bearer ${orgKey}`);
    expect(res.status).toBe(200);
    const breakdown = jsonBody<{
      totalQuantityDecimal: string;
      totalEvents: number;
      groups: Array<{ key: string; quantityDecimal: string }>;
    }>(res);
    expect(breakdown.totalQuantityDecimal).toBe('25');
    expect(breakdown.totalEvents).toBe(2);
    expect(breakdown.groups).toEqual([
      expect.objectContaining({ key: 'us-east', quantityDecimal: '15' }),
      expect.objectContaining({ key: 'eu-west', quantityDecimal: '10' }),
    ]);

    res = await server
      .get(`/v1/admin/rating/cross-org-summary?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}`)
      .set('X-Admin-Key', adminKey);
    expect(res.status).toBe(200);
    const crossOrg = jsonBody<{
      orgs: Array<{ orgId: string; meterTotalCents: string; feeTotalCents: string; totalCents: string }>;
    }>(res);
    const orgRow = crossOrg.orgs.find((o) => o.orgId === orgId);
    expect(orgRow).toMatchObject({ meterTotalCents: '1500', feeTotalCents: '9900', totalCents: '11400' });

    // 8. Unassign plan: historical assignment still protects audit FK with 409; unused plan deletes with 204
    res = await server.delete(`/v1/admin/organizations/${orgId}/plan`).set('X-Admin-Key', adminKey);
    expect(res.status).toBe(204);

    res = await server.delete(`/v1/admin/plans/${planId}`).set('X-Admin-Key', adminKey);
    expect(res.status).toBe(409);

    res = await server
      .post('/v1/admin/plans')
      .set('X-Admin-Key', adminKey)
      .send({ slug: `unused-w5-${suffix}`, name: 'Unused Plan' });
    expect(res.status).toBe(201);
    const unusedPlanId = jsonBody<{ id: string }>(res).id;

    res = await server.delete(`/v1/admin/plans/${unusedPlanId}`).set('X-Admin-Key', adminKey);
    expect(res.status).toBe(204);
  });
});
