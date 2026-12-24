// IMPORTANT: env vars MUST be set before AppModule / ThrottlerModule.forRootAsync
// captures values during module init.
process.env.THROTTLE_ORG_RPS = '3';
process.env.THROTTLE_ADMIN_RPS = '3'; // 3 allows looping 3 times then expecting 429 on 4th

import { Body, Controller, Global, INestApplication, Module, Post, UseGuards } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SkipThrottle } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import request from 'supertest';
import type { Server } from 'node:http';
import { ApiKey } from '../entities/api-key.entity.js';
import { AdminApiKeyGuard } from '../guards/admin-api-key.guard.js';
import { ApiKeyService } from '../services/api-key.service.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { ApiKeyThrottlerModule } from './api-key-throttler.module.js';
import { ApiKeyThrottlerGuard } from './api-key-throttler.guard.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

// Test analogue of the production global RedisModule.
const REDIS_PROVIDER = redisTestProvider();
@Global()
@Module({
  providers: [REDIS_PROVIDER],
  exports: [REDIS_PROVIDER.provide],
})
class TestRedisModule {}

jest.setTimeout(180_000);

@Controller('test/admin/usage')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
class TestAdminUsageController {
  @Post()
  ping(@Body() _body: unknown) {
    return { ok: true };
  }
}

function makeUsageBody(orgId: string) {
  return {
    orgId,
    name: 'flow-run:v',
    occurredAt: new Date().toISOString(),
    llm: 'anthropic',
    model: 'claude-sonnet-5-6',
    inputTokens: '100',
    outputTokens: '200',
  };
}

describe('ApiKeyThrottler per-orgId (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let app: INestApplication;
  let apiKeys: ApiKeyService;

  beforeAll(async () => {
    infra = await acquireIntInfra();
    process.env.REDIS_URL = infra.redisUrl;

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: [Organization, ApiKey],
          synchronize: false,
        }),
        TypeOrmModule.forFeature([Organization, ApiKey]),
        TestRedisModule,
        ApiKeyThrottlerModule,
      ],
      controllers: [TestAdminUsageController],
      providers: [ApiKeyService, AdminApiKeyGuard],
    }).compile();

    app = module.createNestApplication();
    await app.init();

    apiKeys = module.get(ApiKeyService);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (module) await module.close();
    delete process.env.THROTTLE_ORG_RPS;
    delete process.env.THROTTLE_ADMIN_RPS;
  });

  describe('per-orgId admin-scope throttling', () => {
    it('rate-limits by body.orgId when scope=admin and orgId is present', async () => {
      const { plaintext } = await apiKeys.issue({ scope: 'admin', orgId: null, name: 'admin-key-orgid-test' });
      for (let i = 0; i < 3; i++) {
        const res = await request(app.getHttpServer() as Server)
          .post('/test/admin/usage')
          .set('X-Admin-Key', plaintext)
          .send(makeUsageBody('org-A'));
        expect(res.status).toBeLessThan(429);
      }
      const fourth = await request(app.getHttpServer() as Server)
        .post('/test/admin/usage')
        .set('X-Admin-Key', plaintext)
        .send(makeUsageBody('org-A'));
      expect(fourth.status).toBe(429);

      // A different orgId should have its own independent bucket — still within limit.
      const other = await request(app.getHttpServer() as Server)
        .post('/test/admin/usage')
        .set('X-Admin-Key', plaintext)
        .send(makeUsageBody('org-B'));
      expect(other.status).toBeLessThan(429);
    });
  });
});
