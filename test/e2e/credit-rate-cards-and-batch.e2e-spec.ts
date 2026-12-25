import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Server } from 'node:http';
import supertestFn from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { jsonBody } from '../helpers/jsonBody.js';
import { seedAdminApiKey } from '../helpers/seedAdminApiKey.js';

jest.setTimeout(240_000);

describe('Credit rate cards, batch usage, reconciliation, soft caps & partial reserve (e2e)', () => {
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

  it('runs credit peg → rate card lifecycle → batch usage → recon → soft-cap warning → partial reserve', async () => {
    const suffix = Date.now().toString(36);
    const llmSlug = `rc-llm-${suffix}`;
    const modelSlug = `rc-model-${suffix}`;
    const cardSlug = `rc-card-${suffix}`;

    // 1. Seed org + org key
    let res = await server
      .post('/v1/admin/organizations')
      .set('X-Admin-Key', adminKey)
      .send({ name: `RateCardOrg-${suffix}`, emailRecipients: ['billing@acme.test'] });
    expect(res.status).toBe(201);
    const orgId = jsonBody<{ id: string }>(res).id;

    res = await server
      .post(`/v1/admin/organizations/${orgId}/api-keys`)
      .set('X-Admin-Key', adminKey)
      .send({ name: 'primary' });
    expect(res.status).toBe(201);
    const orgKey = jsonBody<{ plaintext: string }>(res).plaintext;

    // 2. Seed LLM, model, and active price
    res = await server
      .post('/v1/admin/catalog/llms')
      .set('X-Admin-Key', adminKey)
      .send({ slug: llmSlug, displayName: 'Rate Card LLM' });
    expect(res.status).toBe(201);

    res = await server
      .post('/v1/admin/catalog/models')
      .set('X-Admin-Key', adminKey)
      .send({
        llmSlug,
        slug: modelSlug,
        displayName: 'Rate Card Model',
      });
    expect(res.status).toBe(201);
    const modelId = jsonBody<{ id: string }>(res).id;

    res = await server
      .post(`/v1/admin/catalog/models/${modelId}/prices`)
      .set('X-Admin-Key', adminKey)
      .send({
        inputMicroCentsPerToken: '300',
        outputMicroCentsPerToken: '1500',
        cacheWriteMicroCentsPerToken: '375',
        cacheReadMicroCentsPerToken: '30',
      });
    expect(res.status).toBe(201);

    // 3. Set credit peg (1 cent per credit = 1_000_000 micro-cents)
    res = await server
      .post('/v1/admin/credit/peg')
      .set('X-Admin-Key', adminKey)
      .send({ creditValueMicroCents: '1000000', effectiveFrom: '2026-01-01T00:00:00Z', createdBy: 'e2e' });
    expect(res.status).toBe(201);

    // 4. Create draft credit rate card with healthy margin (>= floor)
    res = await server
      .post('/v1/admin/credit/rate-cards')
      .set('X-Admin-Key', adminKey)
      .send({
        slug: cardSlug,
        version: '1.0',
        llmSlug,
        modelSlug,
        inPerCredit: 1000,
        outPerCredit: 200,
        cacheReadPerCredit: 10000,
        cacheWritePerCredit: 800,
        marginTargetBps: 15000,
        marginFloorBps: 12000,
      });
    expect(res.status).toBe(201);
    const card = jsonBody<{ id: string; revision: number; status: string }>(res);
    expect(card.status).toBe('DRAFT');

    // Margin readout
    res = await server
      .get(`/v1/admin/credit/rate-cards/${card.id}/margin-readout`)
      .set('X-Admin-Key', adminKey);
    expect(res.status).toBe(200);
    const readout = jsonBody<{ admissible: boolean; blendedMarginBps: number }>(res);
    expect(readout.admissible).toBe(true);
    expect(readout.blendedMarginBps).toBeGreaterThanOrEqual(12000);

    // Publish
    res = await server
      .post(`/v1/admin/credit/rate-cards/${card.id}/publish`)
      .set('X-Admin-Key', adminKey)
      .send({ expectedRevision: card.revision, publishedBy: 'e2e' });
    expect(res.status).toBe(201);
    expect(jsonBody<{ status: string }>(res).status).toBe('PUBLISHED');

    // Rate cards list requires auth and includes published card for org key
    res = await server.get('/v1/credit/rate-cards');
    expect(res.status).toBe(401);
    res = await server.get('/v1/credit/rate-cards').set('Authorization', `Bearer ${orgKey}`);
    expect(res.status).toBe(200);
    expect(jsonBody<{ items: Array<{ id: string }> }>(res).items.some((c) => c.id === card.id)).toBe(true);

    // 5. Configure credit policy with allotment + soft daily warning threshold
    res = await server
      .patch(`/v1/admin/organizations/${orgId}/credit/policy`)
      .set('X-Admin-Key', adminKey)
      .send({
        billingMode: 'PREPAID',
        billingPeriod: 'MONTHLY',
        allotmentCredits: '100',
        dailyWarningCredits: '1',
      });
    expect(res.status).toBe(200);

    // 6. Record batch token usage (org key + admin key)
    const now = new Date();
    const occurredAt = now.toISOString();
    res = await server
      .post('/v1/usage/batch')
      .set('Authorization', `Bearer ${orgKey}`)
      .send({
        events: [
          {
            name: 'org-batch-1',
            occurredAt,
            llm: llmSlug,
            model: modelSlug,
            inputTokens: '2000',
            outputTokens: '400',
            rateCardSlug: cardSlug,
            idempotencyKey: `org-b1-${suffix}`,
          },
          {
            name: 'org-batch-2',
            occurredAt,
            llm: llmSlug,
            model: modelSlug,
            inputTokens: '1000',
            outputTokens: '200',
            rateCardSlug: cardSlug,
            idempotencyKey: `org-b2-${suffix}`,
          },
        ],
      });
    expect(res.status).toBe(201);
    const orgBatch = jsonBody<{ succeededCount: number; failedCount: number; results: Array<{ ok: boolean }> }>(res);
    expect(orgBatch.succeededCount).toBe(2);
    expect(orgBatch.failedCount).toBe(0);

    res = await server
      .post('/v1/admin/usage/batch')
      .set('X-Admin-Key', adminKey)
      .send({
        events: [
          {
            orgId,
            name: 'admin-batch-1',
            occurredAt,
            llm: llmSlug,
            model: modelSlug,
            inputTokens: '1000',
            outputTokens: '200',
            rateCardSlug: cardSlug,
            idempotencyKey: `adm-b1-${suffix}`,
          },
        ],
      });
    expect(res.status).toBe(201);
    expect(jsonBody<{ succeededCount: number }>(res).succeededCount).toBe(1);

    // Usage row includes creditsChargedMicro
    const from = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const to = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
    res = await server
      .get(`/v1/admin/organizations/${orgId}/usage`)
      .set('X-Admin-Key', adminKey)
      .query({ from, to });
    expect(res.status).toBe(200);
    const usageItems = jsonBody<{ items: Array<{ creditsChargedMicro: string | null }> }>(res).items;
    expect(usageItems.length).toBe(3);
    expect(usageItems.every((u) => BigInt(u.creditsChargedMicro ?? '0') > 0n)).toBe(true);

    // 7. Reconciliation returns realized margin rows
    res = await server
      .get('/v1/admin/credit/reconciliation')
      .set('X-Admin-Key', adminKey)
      .query({ orgId, from, to, groupBy: 'model' });
    expect(res.status).toBe(200);
    const recon = jsonBody<{ items: Array<{ key: string; totalCreditsMicro: string; revenueMicroCents: string; costMicroCents: string }> }>(res);
    expect(recon.items.length).toBe(1);
    expect(recon.items[0]!.key).toBe(`${llmSlug}/${modelSlug}`);
    expect(BigInt(recon.items[0]!.totalCreditsMicro)).toBe(8_000_000n); // 4 + 2 + 2 credits
    expect(BigInt(recon.items[0]!.revenueMicroCents)).toBeGreaterThan(BigInt(recon.items[0]!.costMicroCents));

    // 8. Balance check triggers softCapExceeded + DAILY_WARNING
    res = await server
      .get(`/v1/organizations/${orgId}/credit/balance`)
      .set('Authorization', `Bearer ${orgKey}`);
    expect(res.status).toBe(200);
    const balance = jsonBody<{ canProceed: boolean; softCapExceeded: boolean; warnings: Array<{ kind: string }> }>(res);
    expect(balance.canProceed).toBe(true);
    expect(balance.softCapExceeded).toBe(true);
    expect(balance.warnings.some((w) => w.kind === 'DAILY_WARNING')).toBe(true);

    // 9. Reserve credits → extend with custom ttlMs → partial consume returning releasedDeltaMicro
    res = await server
      .post(`/v1/admin/organizations/${orgId}/credit/reserve`)
      .set('X-Admin-Key', adminKey)
      .send({ amountCreditsMicro: '5000000', idempotencyKey: `res-${suffix}` });
    expect(res.status).toBe(200);
    const reservationId = jsonBody<{ reservationId: string }>(res).reservationId;
    expect(reservationId).toBeTruthy();

    res = await server
      .post(`/v1/admin/organizations/${orgId}/credit/extend`)
      .set('X-Admin-Key', adminKey)
      .send({ reservationId, ttlMs: 120_000 });
    expect(res.status).toBe(200);
    expect(jsonBody<{ extended: boolean }>(res).extended).toBe(true);

    res = await server
      .post(`/v1/admin/organizations/${orgId}/credit/consume`)
      .set('X-Admin-Key', adminKey)
      .send({ reservationId, actualCreditsMicro: '1500000' });
    expect(res.status).toBe(200);
    const consumed = jsonBody<{ consumed: boolean; releasedDeltaMicro?: string }>(res);
    expect(consumed.consumed).toBe(true);
    expect(consumed.releasedDeltaMicro).toBe('3500000');

    // 10. Retire the published credit rate card
    res = await server
      .post(`/v1/admin/credit/rate-cards/${card.id}/retire`)
      .set('X-Admin-Key', adminKey);
    expect(res.status).toBe(201);
    expect(jsonBody<{ status: string }>(res).status).toBe('RETIRED');
  });
});
