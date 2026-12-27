import { Module, UseGuards, type DynamicModule, type Provider } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiModule } from '@nestjs/ai';
import { McpModule } from '@nestjs/mcp';
import { AlertsModule } from '../alerts/alerts.module.js';
import { AuthModule } from '../auth/auth.module.js';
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
  createUnconfiguredSentinelModel,
  type TokenAiModuleOptions,
} from './ai.constants.js';
import { aiConfig } from './config/ai.config.js';
import { AdminAiController } from './controllers/admin-ai.controller.js';
import { AiStatusController } from './controllers/ai-status.controller.js';
import { OrgAiController } from './controllers/org-ai.controller.js';
import { AiSettings } from './entities/ai-settings.entity.js';
import { AiToolAuditInterceptor } from './interceptors/ai-tool-audit.interceptor.js';
import { McpAuthModule } from './mcp/mcp-auth.module.js';
import { McpAuthService } from './mcp/mcp-auth.service.js';
import {
  isPrincipalAuthorizedForScopes,
  TOKEN_MCP_SCOPES,
  TOOL_SCOPE_REGISTRY,
} from './mcp/mcp-auth.types.js';
import { McpScopeGuard } from './mcp/mcp-scope.guard.js';
import { AiModelFactory } from './services/ai-model.factory.js';
import { AiProposalService } from './services/ai-proposal.service.js';
import { AiSelfMeteringService } from './services/ai-self-metering.service.js';
import { AiSettingsService } from './services/ai-settings.service.js';
import { AdminAiTools } from './tools/admin-ai.tools.js';
import { McpCatalogCreditTools } from './tools/mcp-catalog-credit.tools.js';
import { McpOrgsOpsTools } from './tools/mcp-orgs-ops.tools.js';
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
  static register(
    options: TokenAiModuleOptions = {},
    extraImports: DynamicModule['imports'] = [],
    extraProviders: Provider[] = [],
  ): DynamicModule {
    const mcpEnabled = process.env.AI_MCP_ENABLED === 'true';
    const oauthIssuer = process.env.MCP_OAUTH_ISSUER?.trim();
    const oauthResource = process.env.MCP_OAUTH_RESOURCE?.trim();
    const oauthConfigured = Boolean(oauthIssuer && oauthResource);

    const mcpAuthModule = McpAuthModule.register(options.authValidator);

    const mcpImports: NonNullable<DynamicModule['imports']> = mcpEnabled
      ? [
          McpModule.forRootAsync({
            path: 'v1/mcp',
            decorators: oauthConfigured ? [] : [UseGuards(McpScopeGuard)],
            imports: [mcpAuthModule],
            inject: [McpAuthService],
            useFactory: (mcpAuthService: McpAuthService) => ({
              name: 'token-svc',
              version: '0.1.0',
              instructions:
                'When asked to configure or modify pricing setups, meters, plans, client deals, or discounts (especially from a sales order), prefer staging changes first via token_svc_stage_setup_draft or token_svc_stage_org_deal_draft so the user can review the diff and test the interactive Gross-to-Net calculator in Pricing Studio before applying live.',
              ...(oauthConfigured
                ? {
                    auth: {
                      verifier: mcpAuthService,
                      resource: oauthResource!,
                      authorizationServers: [oauthIssuer!],
                      scopesSupported: [...TOKEN_MCP_SCOPES],
                    },
                  }
                : {}),
              filter: async (primitives, serving) => {
                const principal = await mcpAuthService.resolvePrincipalForServing(serving);
                if (!principal) {
                  return { tools: [], resources: [] };
                }
                return {
                  tools: primitives.tools.filter((t) =>
                    isPrincipalAuthorizedForScopes(principal, TOOL_SCOPE_REGISTRY.get(t.name)),
                  ),
                  resources: principal.scopes.has('token:admin:read') ? primitives.resources : [],
                };
              },
            }),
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
        mcpAuthModule,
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
        McpCatalogCreditTools,
        McpOrgsOpsTools,
        ...extraProviders,
      ],
      exports: [
        AiSettingsService,
        AiModelFactory,
        AiProposalService,
        AiSelfMeteringService,
        mcpAuthModule,
      ],
    };
  }
}
