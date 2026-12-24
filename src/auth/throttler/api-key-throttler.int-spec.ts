// IMPORTANT: env vars MUST be set before AppModule / ThrottlerModule.forRootAsync
// captures values during module init.
process.env.THROTTLE_ORG_RPS = '3';
process.env.THROTTLE_ADMIN_RPS = '2';

import { Body, Controller, Global, INestApplication, Module, Post, UseGuards } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SkipThrottle } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import request from 'supertest';
import type { Server } from 'node:http';
import { DataSource } from 'typeorm';
import { ApiKey } from '../entities/api-key.entity.js';
import { OrgApiKeyGuard } from '../guards/org-api-key.guard.js';
import { AdminApiKeyGuard } from '../guards/admin-api-key.guard.js';
import { ApiKeyService } from '../services/api-key.service.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { ApiKeyThrottlerModule } from './api-key-throttler.module.js';
import { ApiKeyThrottlerGuard } from './api-key-throttler.guard.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

// Test analogue of the production global RedisModule. The dynamic
// ThrottlerStorageRedisModule needs REDIS_CLIENT to be globally visible.
const REDIS_PROVIDER = redisTestProvider();
@Global()
@Module({
  providers: [REDIS_PROVIDER],
  exports: [REDIS_PROVIDER.provide],
})
class TestRedisModule {}

jest.setTimeout(180_000);

@Controller('test/org')
@UseGuards(OrgApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
class TestOrgController {
  @Post()
  ping(@Body() _body: unknown) {
    return { ok: true };
  }
}

@Controller('test/admin')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
class TestAdminController {
  @Post()
  ping(@Body() _body: unknown) {
    return { ok: true };
  }
}

describe('ApiKeyThrottler (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let app: INestApplication;
  let apiKeys: ApiKeyService;
  let orgId: string;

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
      controllers: [TestOrgController, TestAdminController],
      providers: [ApiKeyService, OrgApiKeyGuard, AdminApiKeyGuard],
    }).compile();

    app = module.createNestApplication();
    await app.init();

    apiKeys = module.get(ApiKeyService);
    const ds = module.get(DataSource);
    const inserted: Array<{ id: string }> = await ds.query(`INSERT INTO organizations (name) VALUES ($1) RETURNING id`, ['Throttler Test Org']);
    orgId = inserted[0].id;
  });

  afterAll(async () => {
    if (app) await app.close();
    if (module) await module.close();
    delete process.env.THROTTLE_ORG_RPS;
    delete process.env.THROTTLE_ADMIN_RPS;
  });

  // Fire the burst CONCURRENTLY (not a sequential await-loop) so all hits land
  // inside the same throttle window regardless of per-request latency. The
  // window is a fixed 1s TTL; a sequential loop is timing-fragile — on a slow
  // runner the key expires mid-loop and a later request resets to 201 (this
  // flaked in CI: the 5th request came back 201 instead of 429). With a
  // concurrent burst the throttler's atomic INCR yields exactly `limit` 201s
  // and the remainder 429 — but in nondeterministic order, so assert the COUNTS
  // of each status rather than their positions.
  it('org bucket allows 3 rps then returns 429', async () => {
    const { plaintext } = await apiKeys.issue({ scope: 'org', orgId, name: 'org-burst' });
    const server = app.getHttpServer() as Server;
    const results = await Promise.all(Array.from({ length: 5 }, () => request(server).post('/test/org').set('Authorization', `Bearer ${plaintext}`).send({})));
    const codes = results.map((r) => r.status);
    expect(codes.filter((c) => c === 201)).toHaveLength(3);
    expect(codes.filter((c) => c === 429)).toHaveLength(2);
  });

  it('admin bucket allows 2 rps then returns 429', async () => {
    const { plaintext } = await apiKeys.issue({ scope: 'admin', orgId: null, name: 'admin-burst' });
    const server = app.getHttpServer() as Server;
    const results = await Promise.all(Array.from({ length: 4 }, () => request(server).post('/test/admin').set('X-Admin-Key', plaintext).send({})));
    const codes = results.map((r) => r.status);
    expect(codes.filter((c) => c === 201)).toHaveLength(2);
    expect(codes.filter((c) => c === 429)).toHaveLength(2);
  });

  it('two distinct org keys have independent buckets', async () => {
    const a = await apiKeys.issue({ scope: 'org', orgId, name: 'org-a' });
    const b = await apiKeys.issue({ scope: 'org', orgId, name: 'org-b' });
    const server = app.getHttpServer() as Server;

    // Burn key A's bucket.
    for (let i = 0; i < 4; i++) {
      await request(server).post('/test/org').set('Authorization', `Bearer ${a.plaintext}`).send({});
    }
    // Key B should still be fully open.
    const res = await request(server).post('/test/org').set('Authorization', `Bearer ${b.plaintext}`).send({});
    expect(res.status).toBe(201);
  });
});
