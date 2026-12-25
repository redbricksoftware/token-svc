import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FakeModel } from '@nestjs/ai/testing';
import type { Server } from 'node:http';
import supertestFn from 'supertest';
import { AppModule } from '../src/app.module.js';
import { AiModelFactory } from '../src/ai/services/ai-model.factory.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { applyRequestDeadlineMiddleware } from '../src/shared/request-deadline.middleware.js';
import { ensureCleanDb } from './helpers/ensureCleanDb.js';
import { seedAdminApiKey } from './helpers/seedAdminApiKey.js';
import { jsonBody } from './helpers/jsonBody.js';

jest.setTimeout(240_000);

const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function containsNoCiphertextShape(body: unknown): boolean {
  const json = JSON.stringify(body);
  return !/[A-Za-z0-9+/=]{12,}:[A-Za-z0-9+/=]{12,}:[A-Za-z0-9+/=]{12,}/.test(json);
}

function extractSseText(body: string): string {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)) as { type?: string; delta?: string })
    .filter((ev) => ev.type === 'text-delta' && typeof ev.delta === 'string')
    .map((ev) => ev.delta)
    .join('');
}

describe('AI Copilot HTTP + DB + Redis (e2e)', () => {
  const originalEncKey = process.env.AI_ENCRYPTION_KEY;
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;
  let orgAId: string;
  let orgAKey: string;
  let orgBId: string;
  let fakeModel: FakeModel;

  beforeAll(async () => {
    process.env.AI_ENCRYPTION_KEY = ENC_KEY;
    await ensureCleanDb();

    fakeModel = new FakeModel([]);
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AiModelFactory)
      .useValue({
        resolveModel: () => Promise.resolve({ model: fakeModel, provider: 'test', modelId: 'fake-model', source: 'test' }),
        invalidate: () => undefined,
      })
      .compile();

    // First verify unconfigured/disabled mode using a fresh non-overridden app instance?
    // Here we test settings/status with DB directly, and chat with FakeModel override.
    app = moduleRef.createNestApplication();
    applyRequestDeadlineMiddleware(app);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);

    adminKey = await seedAdminApiKey();

    // Create Org A and Org B + grant credits
    const orgA = jsonBody<{ id: string }>(
      await server.post('/v1/admin/organizations').set('X-Admin-Key', adminKey).send({ name: 'AI Org A' }).expect(201),
    );
    orgAId = orgA.id;
    orgAKey = jsonBody<{ plaintext: string }>(
      await server.post(`/v1/admin/organizations/${orgAId}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'org-a-key' }).expect(201),
    ).plaintext;

    const orgB = jsonBody<{ id: string }>(
      await server.post('/v1/admin/organizations').set('X-Admin-Key', adminKey).send({ name: 'AI Org B' }).expect(201),
    );
    orgBId = orgB.id;

    const actorUserId = '11111111-1111-4111-8111-111111111111';
    await server
      .post(`/v1/admin/organizations/${orgAId}/credit/grants`)
      .set('X-Admin-Key', adminKey)
      .send({ amountCredits: '1000', reason: 'e2e seed org A', idempotencyKey: 'e2e-ai-org-a-1000', actorUserId })
      .expect(201);

    await server
      .post(`/v1/admin/organizations/${orgBId}/credit/grants`)
      .set('X-Admin-Key', adminKey)
      .send({ amountCredits: '5000', reason: 'e2e seed org B', idempotencyKey: 'e2e-ai-org-b-5000', actorUserId })
      .expect(201);
  });

  afterAll(async () => {
    await app?.close();
    if (originalEncKey === undefined) delete process.env.AI_ENCRYPTION_KEY;
    else process.env.AI_ENCRYPTION_KEY = originalEncKey;
  });

  it('rejects unauthenticated requests (401)', async () => {
    await server.get('/v1/ai/status').expect(401);
    await server.get('/v1/admin/ai/settings').expect(401);
    await server.post('/v1/ai/chat').send({ messages: [] }).expect(401);
    await server.post('/v1/admin/ai/chat').send({ messages: [] }).expect(401);
  });

  it('returns enabled: false before configuration and rejects org key from admin settings (401)', async () => {
    const status = jsonBody<{ enabled: boolean; configured: boolean }>(
      await server.get('/v1/ai/status').set('X-Admin-Key', adminKey).expect(200),
    );
    expect(status.enabled).toBe(false);
    expect(status.configured).toBe(false);

    await server.get('/v1/admin/ai/settings').set('Authorization', `Bearer ${orgAKey}`).expect(401);
  });

  it('persists AES-256-GCM encrypted BYOK settings without exposing plaintext or ciphertext', async () => {
    const prevRelaxed = process.env.WEBHOOK_URL_POLICY_RELAXED;
    delete process.env.WEBHOOK_URL_POLICY_RELAXED;
    try {
      await server
        .put('/v1/admin/ai/settings')
        .set('X-Admin-Key', adminKey)
        .send({ baseUrl: 'http://169.254.169.254/latest/meta-data' })
        .expect(400);
    } finally {
      if (prevRelaxed !== undefined) process.env.WEBHOOK_URL_POLICY_RELAXED = prevRelaxed;
    }

    const updated = jsonBody<{
      enabled: boolean;
      configured: boolean;
      source: string;
      provider: string;
      model: string;
      hasApiKey: boolean;
    }>(
      await server
        .put('/v1/admin/ai/settings')
        .set('X-Admin-Key', adminKey)
        .send({
          enabled: true,
          provider: 'anthropic',
          model: 'claude-sonnet-4',
          apiKey: 'sk-ant-e2e-super-secret',
        })
        .expect(200),
    );

    expect(updated).toMatchObject({
      enabled: true,
      configured: true,
      source: 'db',
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      hasApiKey: true,
    });
    expect(JSON.stringify(updated)).not.toContain('sk-ant-e2e-super-secret');
    expect(containsNoCiphertextShape(updated)).toBe(true);

    const orgStatus = jsonBody<{ enabled: boolean; provider: string; model: string }>(
      await server.get('/v1/ai/status').set('Authorization', `Bearer ${orgAKey}`).expect(200),
    );
    expect(orgStatus).toMatchObject({ enabled: true, provider: 'anthropic', model: 'claude-sonnet-4' });
  });

  it('streams org-scoped chat via FakeModel and enforces hard tenant pinning to Org A', async () => {
    const startCalls = fakeModel.calls.length;
    fakeModel.reply(
      { toolCalls: [{ name: 'org_get_credit_balance', input: {} }] },
      'Org A has 1000 credits.',
    );

    const res = await server
      .post('/v1/ai/chat')
      .set('Authorization', `Bearer ${orgAKey}`)
      .send({ messages: [{ role: 'user', content: 'What is my credit balance?' }] })
      .expect(200);

    expect(res.headers['x-vercel-ai-ui-message-stream']).toBeDefined();
    expect(extractSseText(res.text)).toContain('Org A has 1000 credits.');

    const toolCallTurn = fakeModel.calls[startCalls + 1];
    const balanceOutput = JSON.stringify(toolCallTurn?.toolResults[0]?.output);
    expect(balanceOutput).toContain(orgAId);
    expect(balanceOutput).toContain('"1000"');
    expect(balanceOutput).not.toContain(orgBId);
    expect(balanceOutput).not.toContain('"5000"');
  });

  it('enforces Proposal/Confirm for admin credit grant (no auto-execution; single-use atomic confirm)', async () => {
    const startCalls = fakeModel.calls.length;
    fakeModel.reply(
      {
        toolCalls: [
          {
            name: 'admin_propose_credit_grant',
            input: {
              orgId: orgAId,
              source: 'PROMO',
              amountCredits: '250',
              reason: 'e2e test bonus',
            },
          },
        ],
      },
      'Created credit grant proposal for confirmation.',
    );

    const chatRes = await server
      .post('/v1/admin/ai/chat')
      .set('X-Admin-Key', adminKey)
      .send({ messages: [{ role: 'user', content: 'Grant 250 promo credits to Org A' }] })
      .expect(200);

    expect(chatRes.headers['x-vercel-ai-ui-message-stream']).toBeDefined();
    expect(extractSseText(chatRes.text)).toContain('Created credit grant proposal');

    const toolResult = fakeModel.calls[startCalls + 1]?.toolResults[0]?.output as {
      id: string;
      status: string;
    };
    expect(toolResult.status).toBe('pending_confirmation');
    expect(typeof toolResult.id).toBe('string');

    // Before confirm: Org A MUST still have 1000 credits (never auto-executed)
    const grantsBefore = jsonBody<{ items: Array<{ amountCredits: string }> }>(
      await server.get(`/v1/admin/organizations/${orgAId}/credit/grants`).set('X-Admin-Key', adminKey).expect(200),
    );
    expect(grantsBefore.items).toHaveLength(1);
    expect(grantsBefore.items[0].amountCredits).toBe('1000');

    // Explicit confirm executes once
    const confirmRes = jsonBody<{ proposalId: string; status: string }>(
      await server.post(`/v1/admin/ai/proposals/${toolResult.id}/confirm`).set('X-Admin-Key', adminKey).expect(201),
    );
    expect(confirmRes).toMatchObject({ proposalId: toolResult.id, status: 'executed' });

    const grantsAfter = jsonBody<{ items: Array<{ amountCredits: string }> }>(
      await server.get(`/v1/admin/organizations/${orgAId}/credit/grants`).set('X-Admin-Key', adminKey).expect(200),
    );
    expect(grantsAfter.items).toHaveLength(2);
    expect(grantsAfter.items.reduce((s, g) => s + BigInt(g.amountCredits), 0n)).toBe(1250n);

    // Second confirm fails (single-use atomic getdel)
    await server.post(`/v1/admin/ai/proposals/${toolResult.id}/confirm`).set('X-Admin-Key', adminKey).expect(404);
  });
});

describe('AI Copilot unconfigured mode (no override, 503)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;

  beforeAll(async () => {
    await ensureCleanDb();
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    applyRequestDeadlineMiddleware(app);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);
    adminKey = await seedAdminApiKey();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('returns 503 AI_NOT_CONFIGURED on POST /v1/admin/ai/chat when no key is configured', async () => {
    const res = await server
      .post('/v1/admin/ai/chat')
      .set('X-Admin-Key', adminKey)
      .send({ messages: [{ role: 'user', content: 'hi' }] })
      .expect(503);

    expect(jsonBody<{ code: string }>(res).code).toBe('AI_NOT_CONFIGURED');
  });
});
