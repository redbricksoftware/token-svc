import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Server } from 'node:http';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { jsonBody } from '../helpers/jsonBody.js';
import { seedAdminApiKey } from '../helpers/seedAdminApiKey.js';

// Containers are started in globalSetup; env vars injected in setupFiles.
// The timeout covers slow container pulls on first run.
jest.setTimeout(240_000);

import supertestFn from 'supertest';

interface Envelope<T> {
  items: T[];
  nextCursor?: string | null;
}
interface OrgResponse {
  id: string;
  alertWebhookUrl?: string;
}
interface ApiKeyResponse {
  id: string;
  plaintext: string;
}
interface ModelPriceResponse {
  id: string;
  inputMicroCentsPerToken: string;
  outputMicroCentsPerToken: string;
  cacheWriteMicroCentsPerToken: string;
  cacheReadMicroCentsPerToken: string;
}
interface ModelResponse {
  id: string;
  currentPrice: ModelPriceResponse;
}

describe('Token-svc happy path (e2e)', () => {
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

  it('walks the full flow: bootstrap admin → org → key → usage recording', async () => {
    // 1. Admin bootstrap is on by virtue of OnModuleInit. Verify by hitting an admin endpoint.
    let res = await server.get('/v1/admin/organizations').set('X-Admin-Key', adminKey);
    expect(res.status).toBe(200);
    expect(Array.isArray(jsonBody<Envelope<OrgResponse>>(res).items)).toBe(true);
    expect(res.body).toHaveProperty('nextCursor');

    // 2. Create an organization
    res = await server
      .post('/v1/admin/organizations')
      .set('X-Admin-Key', adminKey)
      .send({ name: 'Acme', emailRecipients: ['ops@acme.com'] });
    expect(res.status).toBe(201);
    const orgId: string = jsonBody<OrgResponse>(res).id;

    // 3. Issue an org key
    res = await server.post(`/v1/admin/organizations/${orgId}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'primary' });
    expect(res.status).toBe(201);
    const orgKey: string = jsonBody<ApiKeyResponse>(res).plaintext;
    expect(orgKey.startsWith('tok_live_')).toBe(true);
    const issuedKeyId: string = jsonBody<ApiKeyResponse>(res).id;

    // 3a. List org keys via the per-org route — envelope shape, includes the just-issued key.
    res = await server.get(`/v1/admin/organizations/${orgId}/api-keys`).set('X-Admin-Key', adminKey);
    expect(res.status).toBe(200);
    expect(Array.isArray(jsonBody<Envelope<ApiKeyResponse>>(res).items)).toBe(true);
    expect(jsonBody<Envelope<ApiKeyResponse>>(res).items.some((k) => k.id === issuedKeyId)).toBe(true);

    // 3b. List api-keys via the admin-scope route — envelope shape.
    res = await server.get('/v1/admin/api-keys?scope=org').set('X-Admin-Key', adminKey);
    expect(res.status).toBe(200);
    expect(Array.isArray(jsonBody<Envelope<ApiKeyResponse>>(res).items)).toBe(true);

    // 4. Record 10 small events.
    //
    // Per-event cost (1000 input, 500 output, claude-sonnet-5-6):
    //   input:  1000 tokens × 200 µ¢/token = 200_000 µ¢
    //   output:  500 tokens × 1000 µ¢/token = 500_000 µ¢
    //   total:  700_000 µ¢ → ceil(700_000 / 1_000_000) = 1¢ per event
    // After 10 events: 10¢ accumulated for the org's current period.
    for (let i = 0; i < 10; i++) {
      res = await server
        .post('/v1/usage')
        .set('Authorization', `Bearer ${orgKey}`)
        .send({
          name: `agent-${i}`,
          occurredAt: new Date().toISOString(),
          llm: 'anthropic',
          model: 'claude-sonnet-5-6',
          inputTokens: '1000',
          outputTokens: '500',
        });
      expect(res.status).toBe(201);
    }

    // 5. Recording is no longer refused at record time.
    //
    // This large event (80k input + 40k output = 56¢, on top of the 10¢ above)
    // used to be answered 402 by UsageService's per-period cents hard-cutoff.
    // FLUX-UX-1 C3 / T7b dropped the cents spending-limit dimension entirely
    // (`org_budget_configs` + the whole `/v1/budget` surface went with it), so
    // record() is now the unconditional accumulate the uncapped path always
    // used. Enforcement moved AHEAD of the run, into the credit ledger
    // (CreditGateService.creditVerdict / the reserve→consume hold) — a spend
    // limit is never applied by refusing to write down what already happened.
    res = await server.post('/v1/usage').set('Authorization', `Bearer ${orgKey}`).send({
      name: 'formerly-over-cutoff',
      occurredAt: new Date().toISOString(),
      llm: 'anthropic',
      model: 'claude-sonnet-5-6',
      inputTokens: '80000',
      outputTokens: '40000',
    });
    expect(res.status).toBe(201);
  });

  it('healthz and readyz both return 200', async () => {
    const liveness = await server.get('/healthz');
    expect(liveness.status).toBe(200);
    expect(liveness.body).toEqual({ status: 'ok' });

    const readiness = await server.get('/readyz');
    expect(readiness.status).toBe(200);
  });

  it('catalog: GET /v1/catalog/models serializes bigint price fields as strings', async () => {
    // Create an org and key for auth
    let res = await server
      .post('/v1/admin/organizations')
      .set('X-Admin-Key', adminKey)
      .send({ name: 'CatalogTestOrg', emailRecipients: ['catalog@test.com'] });
    expect(res.status).toBe(201);
    const orgId: string = jsonBody<OrgResponse>(res).id;

    res = await server.post(`/v1/admin/organizations/${orgId}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'catalog-key' });
    expect(res.status).toBe(201);
    const orgKey: string = jsonBody<ApiKeyResponse>(res).plaintext;

    // List models for anthropic — seeded in bootstrap
    res = await server.get('/v1/catalog/models?llm=anthropic').set('Authorization', `Bearer ${orgKey}`);
    expect(res.status).toBe(200);
    const { items: models, nextCursor } = jsonBody<Envelope<ModelResponse>>(res);
    expect(nextCursor).toBeNull();
    expect(Array.isArray(models)).toBe(true);
    expect(models.length).toBeGreaterThan(0);

    const first = models[0];
    // currentPrice bigint fields must be strings, not numbers
    expect(typeof first.currentPrice.inputMicroCentsPerToken).toBe('string');
    expect(typeof first.currentPrice.outputMicroCentsPerToken).toBe('string');
    expect(typeof first.currentPrice.cacheWriteMicroCentsPerToken).toBe('string');
    expect(typeof first.currentPrice.cacheReadMicroCentsPerToken).toBe('string');

    // POST /v1/admin/catalog/models/:id/prices — use model id from list above
    const modelId: string = first.id;
    res = await server.post(`/v1/admin/catalog/models/${modelId}/prices`).set('X-Admin-Key', adminKey).send({
      inputMicroCentsPerToken: '300',
      outputMicroCentsPerToken: '1500',
      cacheWriteMicroCentsPerToken: '37',
      cacheReadMicroCentsPerToken: '30',
    });
    expect(res.status).toBe(201);
    const price = jsonBody<ModelPriceResponse>(res);
    expect(typeof price.inputMicroCentsPerToken).toBe('string');
    expect(typeof price.outputMicroCentsPerToken).toBe('string');
    expect(res.body).toHaveProperty('effectiveFrom');
    expect(res.body).toHaveProperty('id');
  });

  it('admin org responses never leak alertWebhookSecret or billingWebhookSecret', async () => {
    // Create org, then PUT webhooks with secrets, then re-read via every read path.
    let res = await server
      .post('/v1/admin/organizations')
      .set('X-Admin-Key', adminKey)
      .send({ name: 'SecretOrg', emailRecipients: ['s@test.com'] });
    expect(res.status).toBe(201);
    expect(res.body).not.toHaveProperty('alertWebhookSecret');
    expect(res.body).not.toHaveProperty('billingWebhookSecret');
    const orgId: string = jsonBody<OrgResponse>(res).id;

    res = await server.put(`/v1/admin/organizations/${orgId}/webhooks`).set('X-Admin-Key', adminKey).send({
      alertWebhookUrl: 'https://example.com/alert',
      alertWebhookSecret: 'super-secret-alert',
      billingWebhookUrl: 'https://example.com/billing',
      billingWebhookSecret: 'super-secret-billing',
    });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('alertWebhookSecret');
    expect(res.body).not.toHaveProperty('billingWebhookSecret');
    expect(jsonBody<OrgResponse>(res).alertWebhookUrl).toBe('https://example.com/alert');

    res = await server.get(`/v1/admin/organizations/${orgId}`).set('X-Admin-Key', adminKey);
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('alertWebhookSecret');
    expect(res.body).not.toHaveProperty('billingWebhookSecret');

    res = await server.get('/v1/admin/organizations').set('X-Admin-Key', adminKey);
    expect(res.status).toBe(200);
    const orgList = jsonBody<Envelope<OrgResponse>>(res);
    expect(Array.isArray(orgList.items)).toBe(true);
    for (const o of orgList.items) {
      expect(o).not.toHaveProperty('alertWebhookSecret');
      expect(o).not.toHaveProperty('billingWebhookSecret');
    }

    res = await server.patch(`/v1/admin/organizations/${orgId}`).set('X-Admin-Key', adminKey).send({ name: 'SecretOrgRenamed' });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('alertWebhookSecret');
    expect(res.body).not.toHaveProperty('billingWebhookSecret');
  });

  // Ported from the retired `/v1/budget/check` estimate-validation test when
  // FLUX-UX-1 C3 dropped that surface: the assertion worth keeping is that a
  // missing required bigint-as-string field is refused at the wire boundary,
  // and POST /v1/usage is the live route carrying that DTO family.
  it('usage: missing required bigint field (inputTokens) returns 400', async () => {
    // Create a fresh org + key
    let res = await server
      .post('/v1/admin/organizations')
      .set('X-Admin-Key', adminKey)
      .send({ name: 'UsageValidationOrg', emailRecipients: ['bv@test.com'] });
    expect(res.status).toBe(201);
    const orgId: string = jsonBody<OrgResponse>(res).id;

    res = await server.post(`/v1/admin/organizations/${orgId}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'bv-key' });
    expect(res.status).toBe(201);
    const orgKey: string = jsonBody<ApiKeyResponse>(res).plaintext;

    res = await server.post('/v1/usage').set('Authorization', `Bearer ${orgKey}`).send({
      name: 'missing-input-tokens',
      occurredAt: new Date().toISOString(),
      llm: 'anthropic',
      model: 'claude-sonnet-5-6',
      outputTokens: '500',
    });
    expect(res.status).toBe(400);
  });
});
