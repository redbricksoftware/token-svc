import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AppLoggerModule } from './shared/logger.js';
import { validateEnv } from './config/env.validation.js';
import { DB_STATEMENT_TIMEOUT_MS, DB_CONNECT_TIMEOUT_MS } from './data-source.js';
import { CryptoModule } from './crypto/crypto.module.js';
import { RlsModule } from './db/rls/rls.module.js';
import { installRlsOnDataSource } from './db/rls/rls-query-runner.js';
import { AuthModule } from './auth/auth.module.js';
import { OrganizationsModule } from './organizations/organizations.module.js';
import { CatalogModule } from './catalog/catalog.module.js';
import { CreditModule } from './credit/credit.module.js';
import { CreditPolicyModule } from './credit-policy/credit-policy.module.js';
import { UsageModule } from './usage/usage.module.js';
import { HealthModule } from './health/health.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { AlertsModule } from './alerts/alerts.module.js';
import { BillingExportModule } from './billing-export/billing-export.module.js';
import { BillingTargetsModule } from './billing-targets/billing-targets.module.js';
import { MetersModule } from './meters/meters.module.js';
import { DiscountsModule } from './discounts/discounts.module.js';
import { PlansModule } from './plans/plans.module.js';
import { ConfigDraftsModule } from './config-drafts/config-drafts.module.js';
import { JobsModule } from './jobs/jobs.module.js';
import { ReconModule } from './recon/recon.module.js';
import { BullConnection, BullConnectionModule, BullConnectionStopModule } from './shared/bull-connection.js';
import { RedisModule } from './shared/redis.module.js';
import { ApiKeyThrottlerModule } from './auth/throttler/api-key-throttler.module.js';
import { BillingExportRun } from './billing-export/entities/billing-export-run.entity.js';
import { TokenAiModule } from './ai/ai.module.js';
import { AdminMetersBillingAiTools } from './ai/tools/admin-meters-billing-ai.tools.js';
import { McpMetersBillingTools } from './ai/tools/mcp-meters-billing.tools.js';
import { McpPlansFeaturesTools } from './ai/tools/mcp-plans-features.tools.js';
import { OrgMetersAiTools } from './ai/tools/org-meters-ai.tools.js';
import { McpConfigStudioResource } from './ai/mcp-app/mcp-config-studio.resource.js';
import { McpConfigStudioTools } from './ai/tools/mcp-config-studio.tools.js';

@Module({
  imports: [
    AppLoggerModule.forRoot({ service: 'token-svc' }),
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    TypeOrmModule.forRootAsync({
      useFactory: () => ({
        type: 'postgres',
        url: process.env.DATABASE_URL,
        autoLoadEntities: true,
        synchronize: false,
        logging: false,
        ssl:
          process.env.DATABASE_SSL === 'true'
            ? {
                rejectUnauthorized: process.env.DATABASE_CA_CERT != null,
                ca: process.env.DATABASE_CA_CERT ? Buffer.from(process.env.DATABASE_CA_CERT, 'base64').toString('utf8') : undefined,
              }
            : false,
        extra: { min: 2, max: 10, statement_timeout: DB_STATEMENT_TIMEOUT_MS, connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS },
      }),
      dataSourceFactory: async (options) => {
        if (!options) throw new Error('TypeORM DataSource options missing');
        const ds = new DataSource(options);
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
    ScheduleModule.forRoot(),
    RedisModule,
    CryptoModule,
    RlsModule,
    ApiKeyThrottlerModule,
    HealthModule,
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
    DiscountsModule,
    PlansModule,
    ConfigDraftsModule,
    BillingTargetsModule,
    TokenAiModule.register(
      { includeMeterTools: true, includeBillingTargetTools: true },
      [
        PlansModule,
        DiscountsModule,
        MetersModule,
        BillingTargetsModule,
        BillingExportModule,
        ConfigDraftsModule,
        TypeOrmModule.forFeature([BillingExportRun]),
      ],
      [
        OrgMetersAiTools,
        AdminMetersBillingAiTools,
        McpPlansFeaturesTools,
        McpMetersBillingTools,
        McpConfigStudioResource,
        McpConfigStudioTools,
      ],
    ),
    JobsModule,
    ReconModule,
  ],
})
export class AppModule {}
