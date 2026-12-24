import { Global, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CreditModule } from './credit.module.js';
import { CreditPricingService } from './services/credit-pricing.service.js';
import { TierCreditRateService } from './services/tier-credit-rate.service.js';
import { CreditLedgerService } from './services/credit-ledger.service.js';
import { FlowComputeService } from './services/flow-compute.service.js';
import { CreditGrantService } from './services/credit-grant.service.js';
import { CreditReconService } from './services/credit-recon.service.js';
import { CreditBalanceCacheService } from './services/credit-balance-cache.service.js';
import { REDIS_CLIENT } from '../shared/redis.client.js';
import { ApiKeyThrottlerModule } from '../auth/throttler/api-key-throttler.module.js';
import { ENTITIES } from '../data-source.js';
import { MIGRATIONS } from '../migrations/index.js';
import { acquireIntInfra } from '../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

// Stub REDIS_CLIENT: CreditBalanceCacheService's constructor calls
// `this.client.on('error', ...)`, so an object exposing only `.on()` is enough
// to prove the DI wiring without standing up a real Redis container just for
// this boot test (which exists to catch a missing forFeature/provider entry,
// not to exercise Redis behavior — that's credit-balance-cache.service.int-spec.ts's job).
const redisStub = { on: (): void => undefined };

// Mirrors RedisModule's actual shape in src/shared/redis.module.ts (a
// @Global() module providing REDIS_CLIENT). CreditModule itself never imports
// RedisModule directly — in production it relies on AppModule importing the
// real RedisModule as global. This stub reproduces that same topology: a
// sibling @Global() import alongside CreditModule, not a provider declared
// inside CreditModule.
@Global()
@Module({ providers: [{ provide: REDIS_CLIENT, useValue: redisStub }], exports: [REDIS_CLIENT] })
class StubGlobalRedisModule {}

describe('CreditModule (boot, int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let ds: DataSource;
  let moduleRef: TestingModule;

  beforeAll(async () => {
    infra = await acquireIntInfra();

    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: ENTITIES,
          migrations: MIGRATIONS,
          migrationsRun: false,
          synchronize: false,
        }),
        StubGlobalRedisModule,
        // CatalogModule's controllers apply `@UseGuards(..., ApiKeyThrottlerGuard)`
        // (via OrgOrAdminApiKeyGuard composition on the public route, and directly
        // on the admin route). NestJS eagerly instantiates guard classes referenced
        // in @UseGuards, so ApiKeyThrottlerGuard's THROTTLER:MODULE_OPTIONS
        // dependency must be satisfied even though this test never issues an HTTP
        // request. Mirrors the established pattern in
        // src/auth/guards/catalog-module-di.int-spec.ts. ThrottlerStorageRedis's
        // constructor only stores the REDIS_CLIENT reference (no eager calls), so
        // the StubGlobalRedisModule stub above is sufficient — no real Redis
        // container needed for this boot-only assertion.
        ApiKeyThrottlerModule,
        CreditModule,
      ],
    }).compile();

    ds = moduleRef.get(DataSource);
    await ds.runMigrations({ transaction: 'each' });
  }, 120_000);

  afterAll(async () => {
    // moduleRef.close() tears down the DataSource itself (TypeOrmModule's
    // onModuleDestroy hook calls ds.destroy()) — an explicit ds.destroy() here
    // after close() throws CannotExecuteNotConnectedError (same gotcha
    // documented in src/auth/guards/catalog-module-di.int-spec.ts).
    await moduleRef?.close();
  });

  it('resolves all seven credit services via real Nest DI (catches a missing forFeature entry or provider registration)', () => {
    expect(moduleRef.get(CreditPricingService)).toBeDefined();
    expect(moduleRef.get(TierCreditRateService)).toBeDefined();
    expect(moduleRef.get(CreditLedgerService)).toBeDefined();
    expect(moduleRef.get(FlowComputeService)).toBeDefined();
    expect(moduleRef.get(CreditGrantService)).toBeDefined();
    expect(moduleRef.get(CreditReconService)).toBeDefined();
    expect(moduleRef.get(CreditBalanceCacheService)).toBeDefined();
  });
});
