// What svc's token-svc client relies on for the admin console: the answers as they
// come over the wire (token-svc-ui-001-04, 002-02, 002-05).
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { Server } from 'node:http';
import supertestFn from 'supertest';
import { DataSource } from 'typeorm';
import { runAsAdmin } from '../src/db/rls/rls-context.js';
import type { PublicLlmDTO, PublicModelDTO } from '@redbricksoftware/token-svc-sdk/types';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { ensureCleanDb } from './helpers/ensureCleanDb.js';
import { jsonBody } from './helpers/jsonBody.js';
import { seedAdminApiKey } from './helpers/seedAdminApiKey.js';

interface List<T> {
  items: T[];
  nextCursor: string | null;
}

describe('What the admin console reads (e2e)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;

  beforeAll(async () => {
    await ensureCleanDb();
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

  const get = async <T>(path: string): Promise<T> => jsonBody<T>(await server.get(path).set('X-Admin-Key', adminKey).expect(200));

  describe('webhook secrets', () => {
    const alertSecret = 'alert-secret-0123456789abcdef0123456789';
    const billingSecret = 'billing-secret-0123456789abcdef0123456789';

    it('says whether one is stored, and never what it is', async () => {
      const created = jsonBody<Record<string, unknown>>(await server.post('/v1/admin/organizations').set('X-Admin-Key', adminKey).send({ name: 'webhooks' }).expect(201));
      const path = `/v1/admin/organizations/${String(created.id)}`;
      const none = { alertWebhookConfigured: false, billingWebhookConfigured: false };
      expect(created).toMatchObject(none);
      expect(await get(path)).toMatchObject(none);

      const put = (body: object) => server.put(`${path}/webhooks`).set('X-Admin-Key', adminKey).send(body).expect(200);
      expect(jsonBody(await put({ alertWebhookSecret: alertSecret }))).toMatchObject({ alertWebhookConfigured: true, billingWebhookConfigured: false });
      await put({ billingWebhookSecret: billingSecret });

      const one = await server.get(path).set('X-Admin-Key', adminKey).expect(200);
      const list = await server.get('/v1/admin/organizations').set('X-Admin-Key', adminKey).expect(200);
      expect(jsonBody(one)).toMatchObject({ alertWebhookConfigured: true, billingWebhookConfigured: true });
      expect(jsonBody<List<{ id: string }>>(list).items.find((o) => o.id === created.id)).toMatchObject({ alertWebhookConfigured: true, billingWebhookConfigured: true });
      for (const { text } of [one, list]) {
        expect(text).not.toContain(alertSecret);
        expect(text).not.toContain(billingSecret);
        expect(text).not.toContain('WebhookSecret');
      }

      await put({ alertWebhookSecret: null });
      expect(await get(path)).toMatchObject({ alertWebhookConfigured: false, billingWebhookConfigured: true });
    });
  });

  describe('GET /v1/catalog/models', () => {
    it('without llm lists the models of every provider, each with its provider and current price', async () => {
      await runAsAdmin(() => app.get(DataSource).query(`INSERT INTO models (llm_id, slug, display_name) SELECT id, 'aaa-without-a-price', 'No price' FROM llms WHERE slug = 'openai'`));
      const { items: llms } = await get<List<PublicLlmDTO>>('/v1/catalog/llms');
      expect(llms.length).toBeGreaterThan(1);
      const perLlm = await Promise.all(llms.map((l) => get<List<PublicModelDTO>>(`/v1/catalog/models?llm=${l.slug}`)));

      const all = await get<List<PublicModelDTO>>('/v1/catalog/models');
      expect(all).toEqual({ items: perLlm.flatMap((r) => r.items), nextCursor: null }); // the same models, by provider and slug
      expect(all.items.every((m) => m.llm !== null && m.llm.id === m.llmId)).toBe(true);
      expect(all.items.find((m) => m.slug === 'aaa-without-a-price')?.currentPrice).toBeNull();
      const priced = all.items.find((m) => m.slug === 'claude-opus-5-6')!;
      expect(priced.llm).toEqual({ id: priced.llmId, slug: 'anthropic', displayName: expect.any(String) as string });
      expect(priced.currentPrice).toMatchObject({ modelId: priced.id, inputMicroCentsPerToken: expect.stringMatching(/^\d+$/) as string, effectiveTo: null });
    });

    it('still refuses an empty llm, and knows no models of an unknown one', async () => {
      await server.get('/v1/catalog/models?llm=').set('X-Admin-Key', adminKey).expect(400);
      expect(await get('/v1/catalog/models?llm=nobody')).toEqual({ items: [], nextCursor: null });
    });

    it('documents llm as optional', () => {
      const doc = SwaggerModule.createDocument(app, new DocumentBuilder().build());
      expect(doc.paths['/v1/catalog/models'].get?.parameters).toMatchObject([{ name: 'llm', in: 'query', required: false }]);
    });
  });
});
