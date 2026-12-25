import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Server } from 'node:http';
import supertestFn from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { jsonBody } from '../helpers/jsonBody.js';
import { seedAdminApiKey } from '../helpers/seedAdminApiKey.js';

jest.setTimeout(240_000);

describe('Meters, fees, caps & billing targets (e2e)', () => {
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

  it('exercises meters, fractional rating, voiding, fees, soft/hard caps (ignoring voided), and CSV target lifecycle', async () => {
    const suffix = Date.now().toString(36);
    const seatsSlug = `seats-${suffix}`;
    const outcomesSlug = `outcomes-${suffix}`;
    const proSlug = `pro-${suffix}`;

    // 1. Seed org + org key
    let res = await server
      .post('/v1/admin/organizations')
      .set('X-Admin-Key', adminKey)
      .send({ name: `MetersOrg-${suffix}`, emailRecipients: ['finance@acme.test'] });
    expect(res.status).toBe(201);
    const orgId = jsonBody<{ id: string }>(res).id;

    res = await server
      .post(`/v1/admin/organizations/${orgId}/api-keys`)
      .set('X-Admin-Key', adminKey)
      .send({ name: 'primary' });
    expect(res.status).toBe(201);
    const orgKey = jsonBody<{ plaintext: string }>(res).plaintext;

    // 2. Create 3 meters
    res = await server
      .post('/v1/admin/meters')
      .set('X-Admin-Key', adminKey)
      .send({ slug: seatsSlug, displayName: 'Seats', unit: 'seat', aggregation: 'UNIQUE_COUNT' });
    expect(res.status).toBe(201);
    const seatsMeterId = jsonBody<{ id: string }>(res).id;

    res = await server
      .post('/v1/admin/meters')
      .set('X-Admin-Key', adminKey)
      .send({ slug: outcomesSlug, displayName: 'Outcomes', unit: 'outcome', aggregation: 'SUM' });
    expect(res.status).toBe(201);
    const outcomesMeterId = jsonBody<{ id: string }>(res).id;

    res = await server
      .post('/v1/admin/meters')
      .set('X-Admin-Key', adminKey)
      .send({ slug: proSlug, displayName: 'Pro Services', unit: 'hour', aggregation: 'SUM' });
    expect(res.status).toBe(201);
    const proMeterId = jsonBody<{ id: string }>(res).id;

    // 3. Create & publish PER_UNIT (seats), GRADUATED (outcomes), PACKAGE (pro-services) rate cards
    // seats: $10/seat = 1000 cents = 1_000_000_000 micro-cents
    res = await server
      .post(`/v1/admin/meters/${seatsMeterId}/rate-cards`)
      .set('X-Admin-Key', adminKey)
      .send({ version: '1.0', pricingModel: 'PER_UNIT', unitPriceMicroCents: '1000000000' });
    expect(res.status).toBe(201);
    const seatsCardId = jsonBody<{ id: string }>(res).id;
    res = await server.post(`/v1/admin/meters/rate-cards/${seatsCardId}/publish`).set('X-Admin-Key', adminKey);
    expect([200, 201]).toContain(res.status);

    // outcomes: GRADUATED — first 1 unit at $1.00 (100_000_000 µ¢), above at $0.50 (50_000_000 µ¢)
    res = await server
      .post(`/v1/admin/meters/${outcomesMeterId}/rate-cards`)
      .set('X-Admin-Key', adminKey)
      .send({
        version: '1.0',
        pricingModel: 'GRADUATED',
        tiers: [
          { upToUnitsMicro: '1000000', unitPriceMicroCents: '100000000' },
          { upToUnitsMicro: null, unitPriceMicroCents: '50000000' },
        ],
      });
    expect(res.status).toBe(201);
    const outcomesCardId = jsonBody<{ id: string }>(res).id;
    res = await server.post(`/v1/admin/meters/rate-cards/${outcomesCardId}/publish`).set('X-Admin-Key', adminKey);
    expect([200, 201]).toContain(res.status);

    // Simulate 1.5 outcomes => 1 * $1.00 + 0.5 * $0.50 = $1.25 (125 cents)
    res = await server
      .post(`/v1/admin/meters/rate-cards/${outcomesCardId}/simulate`)
      .set('X-Admin-Key', adminKey)
      .send({ quantity: '1.5' });
    expect([200, 201]).toContain(res.status);
    expect(jsonBody<{ totalCents: string; totalUsd: string }>(res)).toMatchObject({
      totalCents: '125',
      totalUsd: '$1.25',
    });

    // pro-services: PACKAGE — $200 per 1 hour (ceil to whole hour)
    res = await server
      .post(`/v1/admin/meters/${proMeterId}/rate-cards`)
      .set('X-Admin-Key', adminKey)
      .send({
        version: '1.0',
        pricingModel: 'PACKAGE',
        unitPriceMicroCents: '20000000000',
        packageSizeMicro: '1000000',
      });
    expect(res.status).toBe(201);
    const proCardId = jsonBody<{ id: string }>(res).id;
    res = await server.post(`/v1/admin/meters/rate-cards/${proCardId}/publish`).set('X-Admin-Key', adminKey);
    expect([200, 201]).toContain(res.status);

    // 4. Record events: fractional outcomes (idempotent + replay), seats batch, manual pro-services
    const now = new Date();
    const occurredAt = now.toISOString();

    res = await server
      .post('/v1/meter-events')
      .set('Authorization', `Bearer ${orgKey}`)
      .send({
        meterSlug: outcomesSlug,
        occurredAt,
        quantity: '0.1',
        description: 'Partial outcome',
        idempotencyKey: `out-1-${suffix}`,
      });
    expect(res.status).toBe(201);
    const firstOutcome = jsonBody<{ id: string; replayed: boolean; quantityDecimal: string }>(res);
    expect(firstOutcome.replayed).toBe(false);
    expect(firstOutcome.quantityDecimal).toBe('0.1');

    // Replay same idempotency key
    res = await server
      .post('/v1/meter-events')
      .set('Authorization', `Bearer ${orgKey}`)
      .send({
        meterSlug: outcomesSlug,
        occurredAt,
        quantity: '0.1',
        idempotencyKey: `out-1-${suffix}`,
      });
    expect(res.status).toBe(201);
    expect(jsonBody<{ id: string; replayed: boolean }>(res)).toMatchObject({ id: firstOutcome.id, replayed: true });

    // Record another outcome that we will void
    res = await server
      .post('/v1/meter-events')
      .set('Authorization', `Bearer ${orgKey}`)
      .send({
        meterSlug: outcomesSlug,
        occurredAt,
        quantity: '5',
        description: 'Erroneous outcome',
        idempotencyKey: `out-void-${suffix}`,
      });
    expect(res.status).toBe(201);
    const voidEventId = jsonBody<{ id: string }>(res).id;

    // Batch seats
    res = await server
      .post('/v1/meter-events/batch')
      .set('Authorization', `Bearer ${orgKey}`)
      .send({
        events: [
          { meterSlug: seatsSlug, occurredAt, quantity: '1', subjectId: 'user-a' },
          { meterSlug: seatsSlug, occurredAt, quantity: '1', subjectId: 'user-b' },
        ],
      });
    expect(res.status).toBe(201);
    expect(jsonBody<{ succeededCount: number }>(res).succeededCount).toBe(2);

    // Manual admin pro-services hours (1.5h -> 2 packages * $200 = $400)
    res = await server
      .post('/v1/admin/meter-events')
      .set('X-Admin-Key', adminKey)
      .send({
        orgId,
        meterSlug: proSlug,
        occurredAt,
        quantity: '1.5',
        source: 'MANUAL',
        description: 'Onboarding hours',
      });
    expect(res.status).toBe(201);

    // 5. List org meter events & void the erroneous 5-outcome event
    res = await server
      .get(`/v1/admin/organizations/${orgId}/meter-events`)
      .set('X-Admin-Key', adminKey);
    expect(res.status).toBe(200);
    expect(jsonBody<{ items: unknown[] }>(res).items.length).toBe(5);

    res = await server
      .post(`/v1/admin/organizations/${orgId}/meter-events/${voidEventId}/void`)
      .set('X-Admin-Key', adminKey)
      .send({ reason: 'Duplicate import' });
    expect([200, 201]).toContain(res.status);
    expect(jsonBody<{ billable: boolean }>(res).billable).toBe(false);

    // 6. Add recurring BASE_FEE ($50) and FLAT_FEE ($25)
    res = await server
      .post(`/v1/admin/organizations/${orgId}/fee-schedules`)
      .set('X-Admin-Key', adminKey)
      .send({
        kind: 'BASE_FEE',
        cadence: 'MONTHLY',
        sku: 'platform:base',
        name: 'Platform Base',
        amountCents: '5000',
        effectiveFrom: '2026-01-01T00:00:00Z',
      });
    expect(res.status).toBe(201);

    res = await server
      .post(`/v1/admin/organizations/${orgId}/fee-schedules`)
      .set('X-Admin-Key', adminKey)
      .send({
        kind: 'FLAT_FEE',
        cadence: 'MONTHLY',
        sku: 'support:flat',
        name: 'Dedicated Support',
        amountCents: '2500',
        effectiveFrom: '2026-01-01T00:00:00Z',
      });
    expect(res.status).toBe(201);

    // 7. Rating summary totals: seats (2 * $10 = 2000) + outcomes (0.1 * $1 = 10) + pro (2 * $200 = 40000) + base (5000) + flat (2500) = 49510 cents
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
    res = await server
      .get(`/v1/admin/organizations/${orgId}/rating-summary`)
      .set('X-Admin-Key', adminKey)
      .query({ from: periodStart, to: periodEnd });
    expect(res.status).toBe(200);
    const summary = jsonBody<{ totalCents: string; lines: Array<{ sku: string; totalCents: string }> }>(res);
    expect(summary.totalCents).toBe('49510');
    expect(summary.lines.length).toBe(5);

    // 8. Meter caps: softCap 0.5, hardCap 1.0 on outcomes (voided 5-unit event MUST be excluded)
    res = await server
      .post(`/v1/admin/organizations/${orgId}/meter-caps`)
      .set('X-Admin-Key', adminKey)
      .send({ meterSlug: outcomesSlug, window: 'MONTH', softCap: '0.5', hardCap: '1.0' });
    expect(res.status).toBe(201);

    // Current billable is 0.1 — adding 0.1 should be under soft cap
    res = await server
      .post(`/v1/meters/${outcomesSlug}/check`)
      .set('Authorization', `Bearer ${orgKey}`)
      .send({ additionalQuantity: '0.1' });
    expect([200, 201]).toContain(res.status);
    expect(jsonBody<{ canProceed: boolean; softCapExceeded: boolean; hardCapExceeded: boolean; usedMicro: string }>(res)).toMatchObject({
      canProceed: true,
      softCapExceeded: false,
      hardCapExceeded: false,
      usedMicro: '200000',
    });

    // Adding 0.5 => 0.6 crosses soft cap only
    res = await server
      .post(`/v1/admin/organizations/${orgId}/meters/${outcomesSlug}/check`)
      .set('X-Admin-Key', adminKey)
      .send({ additionalQuantity: '0.5' });
    expect([200, 201]).toContain(res.status);
    expect(jsonBody<{ canProceed: boolean; softCapExceeded: boolean; hardCapExceeded: boolean }>(res)).toMatchObject({
      canProceed: true,
      softCapExceeded: true,
      hardCapExceeded: false,
    });

    // Adding 0.9 => 1.0 hits hard cap
    res = await server
      .post(`/v1/meters/${outcomesSlug}/check`)
      .set('Authorization', `Bearer ${orgKey}`)
      .send({ additionalQuantity: '0.9' });
    expect([200, 201]).toContain(res.status);
    expect(jsonBody<{ canProceed: boolean; hardCapExceeded: boolean }>(res)).toMatchObject({
      canProceed: false,
      hardCapExceeded: true,
    });

    // 9. CSV_TEMPLATE billing target: create → preview → submit (idempotent) → paginate → download CSV → replay
    res = await server
      .post('/v1/admin/billing-targets')
      .set('X-Admin-Key', adminKey)
      .send({
        orgId,
        name: `CSV-${suffix}`,
        type: 'CSV_TEMPLATE',
        cadence: 'MONTHLY',
        config: {
          type: 'CSV_TEMPLATE',
          delimiter: ',',
          includeHeader: true,
          columns: [
            { header: 'SKU', source: 'sku' },
            { header: 'Qty', source: 'quantityDecimal' },
            { header: 'Amount', source: 'totalCents', transform: 'CENTS_TO_DECIMAL' },
          ],
        },
      });
    expect(res.status).toBe(201);
    const targetId = jsonBody<{ id: string }>(res).id;

    res = await server
      .post(`/v1/admin/billing-targets/${targetId}/preview`)
      .set('X-Admin-Key', adminKey)
      .send({ orgId, from: periodStart, to: periodEnd });
    expect([200, 201]).toContain(res.status);
    const preview = jsonBody<{ output: string; totalCents: string; lineCount: number }>(res);
    expect(preview.totalCents).toBe('49510');
    expect(preview.lineCount).toBe(5);
    expect(preview.output).toContain('SKU,Qty,Amount');
    expect(preview.output).toContain('platform:base');

    // Submit twice for same period -> idempotent (returns same submission id)
    res = await server
      .post(`/v1/admin/billing-targets/${targetId}/submit`)
      .set('X-Admin-Key', adminKey)
      .send({ orgId, from: periodStart, to: periodEnd });
    expect([200, 201]).toContain(res.status);
    const sub1 = jsonBody<{ id: string; status: string }>(res);
    expect(sub1.status).toBe('SUBMITTED');

    res = await server
      .post(`/v1/admin/billing-targets/${targetId}/submit`)
      .set('X-Admin-Key', adminKey)
      .send({ orgId, from: periodStart, to: periodEnd });
    expect([200, 201]).toContain(res.status);
    expect(jsonBody<{ id: string }>(res).id).toBe(sub1.id);

    // Second period submission so we can verify keyset cursor pagination with limit=1
    const nextPeriodStart = periodEnd;
    const nextPeriodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1)).toISOString();
    res = await server
      .post(`/v1/admin/billing-targets/${targetId}/submit`)
      .set('X-Admin-Key', adminKey)
      .send({ orgId, from: nextPeriodStart, to: nextPeriodEnd });
    expect([200, 201]).toContain(res.status);

    res = await server
      .get('/v1/admin/billing-submissions')
      .set('X-Admin-Key', adminKey)
      .query({ targetId, limit: 1 });
    expect(res.status).toBe(200);
    const page1 = jsonBody<{ items: Array<{ id: string }>; nextCursor: string | null }>(res);
    expect(page1.items.length).toBe(1);
    expect(page1.nextCursor).toBeTruthy();

    res = await server
      .get('/v1/admin/billing-submissions')
      .set('X-Admin-Key', adminKey)
      .query({ targetId, limit: 1, cursor: page1.nextCursor! });
    expect(res.status).toBe(200);
    const page2 = jsonBody<{ items: Array<{ id: string }> }>(res);
    expect(page2.items.length).toBe(1);
    expect(page2.items[0]!.id).not.toBe(page1.items[0]!.id);

    // Download CSV
    res = await server
      .get(`/v1/admin/billing-submissions/${sub1.id}/csv`)
      .set('X-Admin-Key', adminKey);
    expect(res.status).toBe(200);
    expect(res.text).toContain('SKU,Qty,Amount');
    expect(res.text).toContain('platform:base');

    // Replay
    res = await server
      .post(`/v1/admin/billing-submissions/${sub1.id}/replay`)
      .set('X-Admin-Key', adminKey);
    expect([200, 201]).toContain(res.status);
    expect(jsonBody<{ status: string }>(res).status).toBe('SUBMITTED');
  });

  it('exercises TIME_WEIGHTED carry-in with VOLUME rating, MAX/LAST caps ignoring voided, and HTTP_MAPPED/STRIPE redaction + validation', async () => {
    const suffix = Date.now().toString(36);
    const storageSlug = `storage-${suffix}`;
    const peakSlug = `peak-${suffix}`;
    const gaugeSlug = `gauge-${suffix}`;

    let res = await server
      .post('/v1/admin/organizations')
      .set('X-Admin-Key', adminKey)
      .send({ name: `Wave3Org-${suffix}`, emailRecipients: ['ops@wave3.test'] });
    expect(res.status).toBe(201);
    const orgId = jsonBody<{ id: string }>(res).id;

    // 1. TIME_WEIGHTED storage meter + VOLUME rate card (<= 10 GB: $2/GB; > 10 GB: $1/GB)
    res = await server
      .post('/v1/admin/meters')
      .set('X-Admin-Key', adminKey)
      .send({ slug: storageSlug, displayName: 'Storage GB', unit: 'gb-month', aggregation: 'TIME_WEIGHTED' });
    expect(res.status).toBe(201);
    const storageMeterId = jsonBody<{ id: string }>(res).id;

    res = await server
      .post(`/v1/admin/meters/${storageMeterId}/rate-cards`)
      .set('X-Admin-Key', adminKey)
      .send({
        version: '1.0',
        pricingModel: 'VOLUME',
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        tiers: [
          { upToUnitsMicro: '10000000', unitPriceMicroCents: '200000000' },
          { upToUnitsMicro: null, unitPriceMicroCents: '100000000' },
        ],
      });
    expect(res.status).toBe(201);
    const storageCardId = jsonBody<{ id: string }>(res).id;
    res = await server.post(`/v1/admin/meters/rate-cards/${storageCardId}/publish`).set('X-Admin-Key', adminKey);
    expect([200, 201]).toContain(res.status);

    // 30-day window: 10 GB carried in from before periodStart, scaled to 20 GB at exact midpoint (day 15)
    // Weighted average = (10 * 15 + 20 * 15) / 30 = 15 GB -> VOLUME tier (>10) => 15 * $1.00 = $15.00 (1500 cents)
    const periodStart = new Date('2026-04-01T00:00:00.000Z');
    const periodMid = new Date('2026-04-16T00:00:00.000Z');
    const periodEnd = new Date('2026-05-01T00:00:00.000Z');

    res = await server
      .post('/v1/admin/meter-events')
      .set('X-Admin-Key', adminKey)
      .send({
        orgId,
        meterSlug: storageSlug,
        occurredAt: '2026-03-20T00:00:00.000Z',
        quantity: '10',
        description: 'Prior baseline',
      });
    expect(res.status).toBe(201);

    res = await server
      .post('/v1/admin/meter-events')
      .set('X-Admin-Key', adminKey)
      .send({
        orgId,
        meterSlug: storageSlug,
        occurredAt: periodMid.toISOString(),
        quantity: '20',
        description: 'Mid-period expansion',
      });
    expect(res.status).toBe(201);

    res = await server
      .get(`/v1/admin/organizations/${orgId}/rating-summary`)
      .set('X-Admin-Key', adminKey)
      .query({ from: periodStart.toISOString(), to: periodEnd.toISOString() });
    expect(res.status).toBe(200);
    const summary = jsonBody<{ totalCents: string; lines: Array<{ sku: string; quantityDecimal: string; totalCents: string }> }>(res);
    expect(summary.totalCents).toBe('1500');
    expect(summary.lines).toHaveLength(1);
    expect(summary.lines[0]).toMatchObject({
      sku: `meter:${storageSlug}`,
      quantityDecimal: '15',
      totalCents: '1500',
    });

    // 2. MAX and LAST meter caps ignoring voided events
    const now = new Date();
    const nowIso = now.toISOString();
    const earlierIso = new Date(now.getTime() - 60_000).toISOString();

    res = await server
      .post('/v1/admin/meters')
      .set('X-Admin-Key', adminKey)
      .send({ slug: peakSlug, displayName: 'Peak Concurrency', unit: 'conn', aggregation: 'MAX' });
    expect(res.status).toBe(201);

    res = await server
      .post('/v1/admin/meters')
      .set('X-Admin-Key', adminKey)
      .send({ slug: gaugeSlug, displayName: 'Active Gauge', unit: 'unit', aggregation: 'LAST' });
    expect(res.status).toBe(201);

    // Peak: billable 40, voided 999 (must be ignored by MAX cap soft=50 hard=100)
    res = await server
      .post('/v1/admin/meter-events')
      .set('X-Admin-Key', adminKey)
      .send({ orgId, meterSlug: peakSlug, occurredAt: earlierIso, quantity: '40' });
    expect(res.status).toBe(201);
    res = await server
      .post('/v1/admin/meter-events')
      .set('X-Admin-Key', adminKey)
      .send({ orgId, meterSlug: peakSlug, occurredAt: nowIso, quantity: '999' });
    expect(res.status).toBe(201);
    const voidPeakId = jsonBody<{ id: string }>(res).id;
    res = await server
      .post(`/v1/admin/organizations/${orgId}/meter-events/${voidPeakId}/void`)
      .set('X-Admin-Key', adminKey)
      .send({ reason: 'Bad spike' });
    expect([200, 201]).toContain(res.status);

    res = await server
      .post(`/v1/admin/organizations/${orgId}/meter-caps`)
      .set('X-Admin-Key', adminKey)
      .send({ meterSlug: peakSlug, window: 'MONTH', softCap: '50', hardCap: '100' });
    expect(res.status).toBe(201);

    res = await server
      .post(`/v1/admin/organizations/${orgId}/meters/${peakSlug}/check`)
      .set('X-Admin-Key', adminKey)
      .send({ additionalQuantity: '0' });
    expect([200, 201]).toContain(res.status);
    expect(jsonBody<{ canProceed: boolean; softCapExceeded: boolean; hardCapExceeded: boolean; usedMicro: string }>(res)).toMatchObject({
      canProceed: true,
      softCapExceeded: false,
      hardCapExceeded: false,
      usedMicro: '40000000',
    });

    // Gauge: earlier billable 15, later voided 99 -> LAST must pick 15
    res = await server
      .post('/v1/admin/meter-events')
      .set('X-Admin-Key', adminKey)
      .send({ orgId, meterSlug: gaugeSlug, occurredAt: earlierIso, quantity: '15' });
    expect(res.status).toBe(201);
    res = await server
      .post('/v1/admin/meter-events')
      .set('X-Admin-Key', adminKey)
      .send({ orgId, meterSlug: gaugeSlug, occurredAt: nowIso, quantity: '99' });
    expect(res.status).toBe(201);
    const voidGaugeId = jsonBody<{ id: string }>(res).id;
    res = await server
      .post(`/v1/admin/organizations/${orgId}/meter-events/${voidGaugeId}/void`)
      .set('X-Admin-Key', adminKey)
      .send({ reason: 'Bad gauge' });
    expect([200, 201]).toContain(res.status);

    res = await server
      .post(`/v1/admin/organizations/${orgId}/meter-caps`)
      .set('X-Admin-Key', adminKey)
      .send({ meterSlug: gaugeSlug, window: 'MONTH', softCap: '10', hardCap: '50' });
    expect(res.status).toBe(201);

    res = await server
      .post(`/v1/admin/organizations/${orgId}/meters/${gaugeSlug}/check`)
      .set('X-Admin-Key', adminKey)
      .send({ additionalQuantity: '0' });
    expect([200, 201]).toContain(res.status);
    expect(jsonBody<{ canProceed: boolean; softCapExceeded: boolean; hardCapExceeded: boolean; usedMicro: string }>(res)).toMatchObject({
      canProceed: true,
      softCapExceeded: true,
      hardCapExceeded: false,
      usedMicro: '15000000',
    });

    // 3. HTTP_MAPPED & STRIPE targets: secret redaction, preview, PATCH preserving secret, type mismatch 400
    res = await server
      .post('/v1/admin/billing-targets')
      .set('X-Admin-Key', adminKey)
      .send({
        orgId,
        name: `HTTP-${suffix}`,
        type: 'HTTP_MAPPED',
        cadence: 'MONTHLY',
        config: {
          type: 'HTTP_MAPPED',
          url: 'https://billing.example.com/ingest',
          method: 'POST',
          authType: 'BEARER',
          authSecret: 'super-secret-http-token',
          lineItemsKey: 'lines',
          headerMappings: [{ source: 'orgId', target: 'customerId' }],
          lineItemMappings: [
            { source: 'sku', target: 'sku' },
            { source: 'totalCents', target: 'amount', transform: 'CENTS_TO_DECIMAL' },
          ],
        },
      });
    expect(res.status).toBe(201);
    const httpTarget = jsonBody<{ id: string; config: Record<string, unknown> }>(res);
    expect(httpTarget.config.authSecret).toBeUndefined();
    expect(httpTarget.config.authSecretConfigured).toBe(true);

    res = await server
      .post(`/v1/admin/billing-targets/${httpTarget.id}/preview`)
      .set('X-Admin-Key', adminKey)
      .send({ orgId, from: periodStart.toISOString(), to: periodEnd.toISOString() });
    expect([200, 201]).toContain(res.status);
    const httpPreview = jsonBody<{ output: string; totalCents: string }>(res);
    expect(httpPreview.totalCents).toBe('1500');
    expect(JSON.parse(httpPreview.output)).toMatchObject({
      customerId: orgId,
      lines: [{ sku: `meter:${storageSlug}`, amount: '15.00' }],
    });

    // PATCH without authSecret keeps stored secret (authSecretConfigured remains true)
    res = await server
      .patch(`/v1/admin/billing-targets/${httpTarget.id}`)
      .set('X-Admin-Key', adminKey)
      .send({
        name: `HTTP-${suffix}-v2`,
        config: {
          type: 'HTTP_MAPPED',
          url: 'https://billing.example.com/v2/ingest',
          method: 'POST',
          authType: 'BEARER',
          authSecretConfigured: true,
          lineItemsKey: 'items',
          headerMappings: [{ source: 'orgId', target: 'customerId' }],
          lineItemMappings: [{ source: 'sku', target: 'sku' }],
        },
      });
    expect(res.status).toBe(200);
    const patchedHttp = jsonBody<{ name: string; config: Record<string, unknown> }>(res);
    expect(patchedHttp.name).toBe(`HTTP-${suffix}-v2`);
    expect(patchedHttp.config.authSecret).toBeUndefined();
    expect(patchedHttp.config.authSecretConfigured).toBe(true);

    // Mismatched config.type on PATCH -> 400
    res = await server
      .patch(`/v1/admin/billing-targets/${httpTarget.id}`)
      .set('X-Admin-Key', adminKey)
      .send({
        config: { type: 'STRIPE', mode: 'BOTH', stripeCustomerId: 'cus_bad' },
      });
    expect(res.status).toBe(400);

    // STRIPE target redaction + dry-run preview
    res = await server
      .post('/v1/admin/billing-targets')
      .set('X-Admin-Key', adminKey)
      .send({
        orgId,
        name: `Stripe-${suffix}`,
        type: 'STRIPE',
        cadence: 'MONTHLY',
        config: {
          type: 'STRIPE',
          mode: 'BOTH',
          apiKey: 'sk_test_secret_value_1234',
          stripeCustomerId: 'cus_wave3',
          meterEventMap: { [storageSlug]: 'storage_gb' },
        },
      });
    expect(res.status).toBe(201);
    const stripeTarget = jsonBody<{ id: string; config: Record<string, unknown> }>(res);
    expect(stripeTarget.config.apiKey).toBeUndefined();
    expect(stripeTarget.config.apiKeyConfigured).toBe(true);

    res = await server
      .post(`/v1/admin/billing-targets/${stripeTarget.id}/preview`)
      .set('X-Admin-Key', adminKey)
      .send({ orgId, from: periodStart.toISOString(), to: periodEnd.toISOString() });
    expect([200, 201]).toContain(res.status);
    const stripePreview = jsonBody<{ output: string; totalCents: string }>(res);
    expect(stripePreview.totalCents).toBe('1500');
    const planned = JSON.parse(stripePreview.output) as Array<{ url: string; form: Record<string, string> }>;
    expect(planned.some((p) => p.url.includes('/meter_events') && p.form.event_name === 'storage_gb' && p.form['payload[value]'] === '15')).toBe(true);
    expect(planned.some((p) => p.url.includes('/invoiceitems') && p.form.amount === '1500')).toBe(true);

    // Mismatched config.type on POST -> 400
    res = await server
      .post('/v1/admin/billing-targets')
      .set('X-Admin-Key', adminKey)
      .send({
        orgId,
        name: 'BadMismatch',
        type: 'STRIPE',
        config: { type: 'CSV_TEMPLATE', columns: [] },
      });
    expect(res.status).toBe(400);
  });
});
