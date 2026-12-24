/**
 * AUTH-1: Integration spec that boots CatalogModule end-to-end against real
 * Postgres + Redis testcontainers to verify that OrgOrAdminApiKeyGuard is
 * correctly wired through AuthModule's DI graph.
 *
 * If AuthModule stops exporting OrgOrAdminApiKeyGuard (or stops providing it),
 * NestJS will throw a runtime DI error during module compilation and this test
 * fails — catching the regression before it reaches production.
 *
 * ThrottlerModule dependency: CatalogModule's PublicCatalogController uses
 * ApiKeyThrottlerGuard (via OrgOrAdminApiKeyGuard composition on that route).
 * ApiKeyThrottlerGuard depends on THROTTLER:MODULE_OPTIONS, which is provided
 * by ApiKeyThrottlerModule. In the real app this is registered globally via
 * app.module.ts; in this isolated test module we must include it explicitly
 * along with the Redis testcontainer that backs its storage adapter.
 */
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApiKey } from '../entities/api-key.entity.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { AuthModule } from '../auth.module.js';
import { CatalogModule } from '../../catalog/catalog.module.js';
import { ApiKeyThrottlerModule } from '../throttler/api-key-throttler.module.js';
import { OrgOrAdminApiKeyGuard } from './org-or-admin-api-key.guard.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

// Mirror the pattern from api-key-throttler.int-spec.ts: expose REDIS_CLIENT
// globally so ThrottlerStorageRedisModule (inside ApiKeyThrottlerModule) can
// inject it when the dynamic ThrottlerModule.forRootAsync factory runs.
const REDIS_PROVIDER = redisTestProvider();
@Global()
@Module({
  providers: [REDIS_PROVIDER],
  exports: [REDIS_PROVIDER.provide],
})
class TestRedisModule {}

describe('CatalogModule DI — OrgOrAdminApiKeyGuard (AUTH-1)', () => {
  let infra: { databaseUrl: string; redisUrl: string };

  beforeAll(async () => {
    infra = await acquireIntInfra();

    // ThrottlerModule.forRootAsync's factory captures REDIS_URL at module init.
    process.env.REDIS_URL = infra.redisUrl;
  });

  afterAll(() => {
    // DataSource teardown is handled by moduleRef.close() inside the test;
    // calling ds.destroy() here after the module is closed would throw
    // CannotExecuteNotConnectedError. Just stop the containers.
    delete process.env.REDIS_URL;
  });

  it('compiles CatalogModule with AuthModule without DI errors and resolves OrgOrAdminApiKeyGuard', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          // Organization must be registered alongside ApiKey so TypeORM can
          // resolve the ApiKey#organization relation target (ARCH-008).
          entities: [ApiKey, Organization, Llm, Model, ModelPrice],
          synchronize: false,
        }),
        // Provide REDIS_CLIENT globally so ApiKeyThrottlerModule's Redis
        // storage adapter can resolve it (mirrors the production app.module.ts
        // + RedisModule global registration pattern).
        TestRedisModule,
        ApiKeyThrottlerModule,
        AuthModule,
        CatalogModule,
      ],
    }).compile();

    // The guard must be resolvable — if AuthModule no longer exports it, this
    // throws a NestJS "cannot find provider" error and the test fails.
    const guard = moduleRef.get(OrgOrAdminApiKeyGuard);
    expect(guard).toBeDefined();
    expect(guard).toBeInstanceOf(OrgOrAdminApiKeyGuard);

    await moduleRef.close();
  });
});
