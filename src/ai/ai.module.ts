import { Module, UseGuards, type DynamicModule, type Provider } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiModule } from '@nestjs/ai';
import { McpModule } from '@nestjs/mcp';
import { AlertsModule } from '../alerts/alerts.module.js';
import { AuthModule } from '../auth/auth.module.js';
import type { RequestWithApiAuth } from '../auth/guards/auth-context.helper.js';
import { OrgOrAdminApiKeyGuard } from '../auth/guards/org-or-admin-api-key.guard.js';
import { ApiKeyThrottlerModule } from '../auth/throttler/api-key-throttler.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { CreditReservation } from '../credit/entities/credit-reservation.entity.js';
import { CreditModule } from '../credit/credit.module.js';
import { CreditPolicyModule } from '../credit-policy/credit-policy.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { ReconModule } from '../recon/recon.module.js';
import { RedisModule } from '../shared/redis.module.js';
import { UsageModule } from '../usage/usage.module.js';
import {
  AI_MODULE_FEATURE_OPTIONS,
  ALL_ADMIN_TOOL_NAMES,
  ALL_ORG_TOOL_NAMES,
  createUnconfiguredSentinelModel,
  type TokenAiModuleOptions,
} from './ai.constants.js';
import { aiConfig } from './config/ai.config.js';
import { AdminAiController } from './controllers/admin-ai.controller.js';
import { AiStatusController } from './controllers/ai-status.controller.js';
import { OrgAiController } from './controllers/org-ai.controller.js';
import { AiSettings } from './entities/ai-settings.entity.js';
import { AiToolAuditInterceptor } from './interceptors/ai-tool-audit.interceptor.js';
import { AiModelFactory } from './services/ai-model.factory.js';
import { AiProposalService } from './services/ai-proposal.service.js';
import { AiSelfMeteringService } from './services/ai-self-metering.service.js';
import { AiSettingsService } from './services/ai-settings.service.js';
import { AdminAiTools } from './tools/admin-ai.tools.js';
import { OrgAiTools } from './tools/org-ai.tools.js';

/**
 * Self-contained, zero-`@kineticflux/*` AI Copilot & optional MCP module.
 *
 * Designed as a `DynamicModule` so the exact same `src/ai/` core drops cleanly
 * into both `token-svc-standalone` (`register({ includeMeterTools: true,
 * includeBillingTargetTools: true })`) and `token-svc` (`register()`).
 */
@Module({})
export class TokenAiModule {
  static register(options: TokenAiModuleOptions = {}, extraImports: DynamicModule['imports'] = [], extraProviders: Provider[] = []): DynamicModule {
    const mcpEnabled = process.env.AI_MCP_ENABLED === 'true';

    const mcpImports: NonNullable<DynamicModule['imports']> = mcpEnabled
      ? [
          McpModule.forRoot({
            name: 'token-svc',
            version: '0.1.0',
            path: 'v1/mcp',
            decorators: [UseGuards(OrgOrAdminApiKeyGuard)],
            filter: (primitives, serving) => {
              const req = serving.request as RequestWithApiAuth | undefined;
              const scope = req?.apiKey?.scope;
              if (scope === 'admin') {
                return { tools: primitives.tools.filter((t) => ALL_ADMIN_TOOL_NAMES.has(t.name)) };
              }
              if (scope === 'org') {
                return { tools: primitives.tools.filter((t) => ALL_ORG_TOOL_NAMES.has(t.name)) };
              }
              return { tools: [] };
            },
          }),
        ]
      : [];

    return {
      module: TokenAiModule,
      imports: [
        ConfigModule.forFeature(aiConfig),
        TypeOrmModule.forFeature([AiSettings, CreditReservation]),
        RedisModule,
        AuthModule,
        ApiKeyThrottlerModule,
        CatalogModule,
        CreditModule,
        CreditPolicyModule,
        UsageModule,
        OrganizationsModule,
        AlertsModule,
        ReconModule,
        AiModule.forRootAsync({
          imports: [ConfigModule.forFeature(aiConfig)],
          inject: [aiConfig.KEY],
          useFactory: (cfg: ConfigType<typeof aiConfig>) => ({
            models: {
              default: createUnconfiguredSentinelModel(),
            },
            defaults: {
              timeout: cfg.timeoutMs,
              maxSteps: cfg.maxSteps,
              budget: {
                maxTokens: cfg.maxTokens,
                maxCost: cfg.maxCostUsd,
              },
            },
          }),
        }),
        ...mcpImports,
        ...(extraImports ?? []),
      ],
      controllers: [AiStatusController, AdminAiController, OrgAiController],
      providers: [
        { provide: AI_MODULE_FEATURE_OPTIONS, useValue: options },
        AiSettingsService,
        AiModelFactory,
        AiProposalService,
        AiSelfMeteringService,
        AiToolAuditInterceptor,
        OrgAiTools,
        AdminAiTools,
        ...extraProviders,
      ],
      exports: [AiSettingsService, AiModelFactory, AiProposalService, AiSelfMeteringService],
    };
  }
}
