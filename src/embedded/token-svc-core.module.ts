import { DynamicModule, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AlertsModule } from '../alerts/alerts.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { BillingExportModule } from '../billing-export/billing-export.module.js';
import { BillingTargetsModule } from '../billing-targets/billing-targets.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { CreditPolicyModule } from '../credit-policy/credit-policy.module.js';
import { CreditModule } from '../credit/credit.module.js';
import { CryptoModule } from '../crypto/crypto.module.js';
import { DB_CONNECT_TIMEOUT_MS, DB_STATEMENT_TIMEOUT_MS, ENTITIES } from '../data-source.js';
import { installRlsOnDataSource } from '../db/rls/rls-query-runner.js';
import { RlsModule } from '../db/rls/rls.module.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { MetersModule } from '../meters/meters.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { PlansModule } from '../plans/plans.module.js';
import { ReconModule } from '../recon/recon.module.js';
import { BullConnection, BullConnectionModule, BullConnectionStopModule } from '../shared/bull-connection.js';
import { AppLoggerModule } from '../shared/logger.js';
import { RedisModule } from '../shared/redis.module.js';
import { UsageModule } from '../usage/usage.module.js';

export interface EmbeddedTokenSvcOptions {
  /** PostgreSQL runtime URL — MUST be a NOSUPERUSER NOBYPASSRLS role (e.g. token_svc_app) when RLS is enabled. */
  databaseUrl: string;
  /** Redis connection URL for BullMQ, rate limiting, and cron leader locks. */
  redisUrl: string;
  /** Whether to start BullMQ workers, @Cron schedulers, and reconcilers in-process (default: false). */
  enableWorkers?: boolean;
  /** Master KEK hex string (64 chars / 32 bytes) for per-tenant envelope encryption. */
  tenantCryptoKek?: string;
  /** Enforce non-superuser + FORCE RLS assertion at boot. */
  enforceRlsRoleCheck?: boolean;
  /** Optional pool bounds (defaults: min=2, max=10). */
  poolMin?: number;
  poolMax?: number;
}

/**
 * Reusable NestJS core module for **embedded (in-process) metering mode**.
 *
 * Host Node/NestJS apps can embed token-svc directly against their own Postgres
 * and Redis with zero HTTP hop while retaining PostgreSQL RLS, per-tenant DEK
 * envelope encryption, N-level org hierarchy, and ERP billing pipelines.
 */
@Module({})
export class TokenSvcCoreModule {
  static forRoot(options: EmbeddedTokenSvcOptions): DynamicModule {
    process.env.DATABASE_URL = options.databaseUrl;
    process.env.REDIS_URL = options.redisUrl;
    if (options.tenantCryptoKek) {
      process.env.TENANT_CRYPTO_KEK = options.tenantCryptoKek;
    }
    if (options.enforceRlsRoleCheck !== undefined) {
      process.env.RLS_ENFORCE_ROLE_CHECK = options.enforceRlsRoleCheck ? 'true' : 'false';
    }

    const enableWorkers = options.enableWorkers === true;

    const imports: DynamicModule['imports'] = [
      AppLoggerModule.forRoot({ service: 'token-svc-embedded' }),
      ConfigModule.forRoot({ isGlobal: true }),
      TypeOrmModule.forRootAsync({
        useFactory: () => ({
          type: 'postgres',
          url: options.databaseUrl,
          entities: ENTITIES,
          synchronize: false,
          logging: false,
          extra: {
            min: options.poolMin ?? 2,
            max: options.poolMax ?? 10,
            statement_timeout: DB_STATEMENT_TIMEOUT_MS,
            connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS,
          },
        }),
        dataSourceFactory: async (dsOptions) => {
          if (!dsOptions) throw new Error('TypeORM DataSource options missing');
          const ds = new DataSource(dsOptions);
          await ds.initialize();
          return installRlsOnDataSource(ds);
        },
      }),
      BullModule.forRootAsync({
        imports: [BullConnectionModule],
        inject: [BullConnection],
        useFactory: (redis: BullConnection) => ({ connection: redis.options() }),
      }),
      BullConnectionStopModule,
      RedisModule,
      CryptoModule,
      RlsModule,
      AuthModule,
      OrganizationsModule,
      CatalogModule,
      CreditModule,
      CreditPolicyModule,
      UsageModule,
      NotificationsModule,
      AlertsModule,
      BillingExportModule,
      MetersModule,
      PlansModule,
      BillingTargetsModule,
    ];

    if (enableWorkers) {
      imports.push(ScheduleModule.forRoot(), JobsModule, ReconModule);
    }

    return {
      module: TokenSvcCoreModule,
      imports,
      exports: [
        CryptoModule,
        RlsModule,
        OrganizationsModule,
        CreditModule,
        CreditPolicyModule,
        UsageModule,
        MetersModule,
        PlansModule,
        BillingExportModule,
        BillingTargetsModule,
      ],
    };
  }
}
