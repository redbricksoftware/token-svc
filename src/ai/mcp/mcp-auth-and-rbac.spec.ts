import 'reflect-metadata';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject, type webcrypto } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test, type TestingModule } from '@nestjs/testing';
import { McpHttpService, McpModule, McpRegistry } from '@nestjs/mcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Module, type DynamicModule, type INestApplicationContext } from '@nestjs/common';
import { WebhookDeliveriesService } from '../../alerts/services/webhook-deliveries.service.js';
import { ApiKeyService } from '../../auth/services/api-key.service.js';
import { BillingExportRun } from '../../billing-export/entities/billing-export-run.entity.js';
import { BillingExportService } from '../../billing-export/services/billing-export.service.js';
import { BillingTargetsService } from '../../billing-targets/services/billing-targets.service.js';
import { CatalogService } from '../../catalog/services/catalog.service.js';
import { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import { CreditEstimateService } from '../../credit/services/credit-estimate.service.js';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { CreditLedgerService } from '../../credit/services/credit-ledger.service.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import { CreditReconService } from '../../credit/services/credit-recon.service.js';
import { CreditPolicyService } from '../../credit-policy/services/credit-policy.service.js';
import { PeriodCloseService } from '../../credit-policy/services/period-close.service.js';
import { MeterAggregationService } from '../../meters/services/meter-aggregation.service.js';
import { MeterAnalyticsService } from '../../meters/services/meter-analytics.service.js';
import { MeterCapService } from '../../meters/services/meter-cap.service.js';
import { MeterEventsService } from '../../meters/services/meter-events.service.js';
import { MetersService } from '../../meters/services/meters.service.js';
import { OrgFeeSchedulesService } from '../../meters/services/org-fee-schedules.service.js';
import { OrganizationsService } from '../../organizations/services/organizations.service.js';
import { FeatureDefinitionsService } from '../../plans/services/feature-definitions.service.js';
import { PlansService } from '../../plans/services/plans.service.js';
import { IntegrityCheckService } from '../../recon/services/integrity-check.service.js';
import { ConfigDraftSimulatorService } from '../../config-drafts/services/config-draft-simulator.service.js';
import { ConfigDraftsService } from '../../config-drafts/services/config-drafts.service.js';
import { ConfigDraftKindENUM, ConfigDraftStatusENUM } from '../../config-drafts/dto/config-drafts.dto.js';
import { CrossOrgCostSummaryService } from '../../usage/services/cross-org-cost-summary.service.js';
import { UsageAggregationService } from '../../usage/services/usage-aggregation.service.js';
import { AiProposalService } from '../services/ai-proposal.service.js';
import { AiToolAuditInterceptor } from '../interceptors/ai-tool-audit.interceptor.js';
import { CONFIG_STUDIO_RESOURCE_URI, McpConfigStudioResource } from '../mcp-app/mcp-config-studio.resource.js';
import { AdminAiTools } from '../tools/admin-ai.tools.js';
import { AdminMetersBillingAiTools } from '../tools/admin-meters-billing-ai.tools.js';
import { McpCatalogCreditTools } from '../tools/mcp-catalog-credit.tools.js';
import { McpConfigStudioTools } from '../tools/mcp-config-studio.tools.js';
import { McpMetersBillingTools } from '../tools/mcp-meters-billing.tools.js';
import { McpOrgsOpsTools } from '../tools/mcp-orgs-ops.tools.js';
import { McpPlansFeaturesTools } from '../tools/mcp-plans-features.tools.js';
import { OrgAiTools } from '../tools/org-ai.tools.js';
import { OrgMetersAiTools } from '../tools/org-meters-ai.tools.js';
import { JwksJwtVerifier } from './jwks-jwt.verifier.js';
import { McpAuthService } from './mcp-auth.service.js';
import {
  isPrincipalAuthorizedForScopes,
  MCP_AUTH_VALIDATOR,
  TOKEN_MCP_SCOPES,
  TOOL_SCOPE_REGISTRY,
  type McpAuthValidator,
} from './mcp-auth.types.js';
import { McpScopeGuard } from './mcp-scope.guard.js';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const LLM_ID = '22222222-2222-4222-8222-222222222222';
const MODEL_ID = '33333333-3333-4333-8333-333333333333';
const FEATURE_ID = '44444444-4444-4444-8444-444444444444';
const PLAN_ID = '55555555-5555-4555-8555-555555555555';
const ASSIGN_ID = '66666666-6666-4666-8666-666666666666';
const GRANT_ID = '77777777-7777-4777-8777-777777777777';
const KEY_ID = '88888888-8888-4888-8888-888888888888';

function signEdJwt(payload: Record<string, unknown>, privateKey: KeyObject, kid = 'k1'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = cryptoSign(null, Buffer.from(`${header}.${body}`), privateKey).toString('base64url');
  return `${header}.${body}.${sig}`;
}

function makeMockServices() {
  const now = new Date('2026-12-25T12:00:00.000Z');
  return {
    apiKeys: {
      verify: jest.fn(),
      issue: jest.fn().mockResolvedValue({
        plaintext: 'tok_live_secret_once_999',
        record: {
          id: KEY_ID,
          orgId: ORG_ID,
          name: 'mcp-key',
          keyPrefix: 'tok_live_sec',
          scope: 'org',
          mcpRole: null,
          mcpScopes: null,
          lastUsedAt: null,
          revokedAt: null,
          createdAt: now,
        },
      }),
      revoke: jest.fn().mockResolvedValue(undefined),
      listByOrgId: jest.fn().mockResolvedValue([]),
      listByScope: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
    },
    catalog: {
      listLlms: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      createLlm: jest.fn().mockResolvedValue({ id: LLM_ID, slug: 'anthropic', displayName: 'Anthropic' }),
      listModels: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      listModelsByLlmSlug: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      createModel: jest.fn().mockResolvedValue({
        id: MODEL_ID,
        llmId: LLM_ID,
        slug: 'claude-sonnet-4',
        displayName: 'Claude Sonnet 4',
        isActive: true,
        retiredAt: null,
        maxContextTokens: 200000,
        supportsToolCalling: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        supportsVision: true,
      }),
      updateModelCapabilities: jest.fn(),
      listPriceHistory: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      setCurrentPrice: jest.fn().mockResolvedValue({
        id: '99999999-9999-4999-8999-999999999999',
        modelId: MODEL_ID,
        inputMicroCentsPerToken: 300n,
        outputMicroCentsPerToken: 1500n,
        cacheWriteMicroCentsPerToken: 375n,
        cacheReadMicroCentsPerToken: 30n,
        audioSecondMicroCents: 0n,
        charMicroCents: 0n,
        effectiveFrom: now,
        effectiveTo: null,
      }),
    },
    pricing: {
      currentOrNull: jest.fn().mockResolvedValue(1000n),
      setPeg: jest.fn(),
    },
    rateCards: {
      list: jest.fn().mockResolvedValue([]),
      getById: jest.fn(),
      createDraft: jest.fn(),
      updateDraft: jest.fn(),
      deleteDraft: jest.fn(),
      marginReadout: jest.fn(),
      publish: jest.fn(),
      retire: jest.fn(),
    },
    recon: { reconcile: jest.fn() },
    orgs: {
      list: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      get: jest.fn().mockResolvedValue({
        id: ORG_ID,
        name: 'Acme AI',
        isActive: true,
        currency: 'USD',
        emailRecipients: [],
        billingExportDayOfMonth: 1,
        alertWebhookUrl: null,
        alertWebhookSecret: 'super-secret-webhook',
        alertEventFilter: null,
        billingWebhookUrl: null,
        billingWebhookSecret: null,
        createdAt: now,
        updatedAt: now,
      }),
      create: jest.fn().mockResolvedValue({
        id: ORG_ID,
        name: 'Acme AI',
        isActive: true,
        currency: 'USD',
        emailRecipients: [],
        billingExportDayOfMonth: 1,
        alertWebhookUrl: null,
        alertWebhookSecret: null,
        billingWebhookUrl: null,
        billingWebhookSecret: null,
        createdAt: now,
        updatedAt: now,
      }),
      update: jest.fn(),
    },
    policy: {
      getForOrg: jest.fn().mockResolvedValue({
        orgId: ORG_ID,
        billingMode: 'PREPAID',
        billingPeriod: 'MONTHLY',
        allotmentCredits: 1000n,
        overageCapCredits: null,
        rolloverPercent: 0,
        thresholdPercents: [80],
        negotiatedOverageRateMicroCents: null,
        metering: 'METERED',
      }),
      getLatestMeteringChange: jest.fn().mockResolvedValue(null),
      upsert: jest.fn(),
      setMetering: jest.fn().mockResolvedValue(true),
    },
    periodClose: { changeTerms: jest.fn() },
    grants: {
      listForOrg: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      grant: jest.fn().mockResolvedValue({
        id: GRANT_ID,
        orgId: ORG_ID,
        source: 'ADJUSTMENT',
        amountCredits: 500n,
        grantedAt: now,
        expiresAt: null,
        periodKey: '2026-12',
        metadata: { kind: 'OPS_ADJUSTMENT', reason: 'initial seed' },
        idempotencyKey: 'grant-1',
        createdAt: now,
      }),
    },
    ledger: {
      periodBalance: jest.fn().mockResolvedValue({
        periodStart: now,
        periodEnd: now,
        metering: 'METERED',
        allotmentCredits: 1000n,
        grantedCredits: 200n,
        spentMicro: 0n,
        heldMicro: 0n,
      }),
    },
    webhooks: { listForOrg: jest.fn(), replay: jest.fn(), sendTestWebhook: jest.fn() },
    features: {
      listFeatures: jest.fn().mockResolvedValue([]),
      getFeatureById: jest.fn(),
      createFeature: jest.fn().mockResolvedValue({
        id: FEATURE_ID,
        key: 'sso',
        name: 'SSO',
        description: null,
        valueType: 'boolean',
        options: [],
        defaultValue: false,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      }),
      updateFeature: jest.fn(),
      deleteFeature: jest.fn(),
    },
    plans: {
      listPlans: jest.fn().mockResolvedValue([]),
      getPlanById: jest.fn(),
      createPlan: jest.fn().mockResolvedValue({
        id: PLAN_ID,
        slug: 'enterprise',
        name: 'Enterprise',
        description: null,
        isActive: true,
        creditPolicyDefaults: null,
        feeDefaults: [],
        meterCapDefaults: [],
        entitlements: { sso: true },
        createdAt: now,
        updatedAt: now,
      }),
      updatePlan: jest.fn(),
      deletePlan: jest.fn(),
      getOrgPlan: jest.fn().mockResolvedValue(null),
      assignPlanToOrg: jest.fn().mockResolvedValue({
        id: ASSIGN_ID,
        orgId: ORG_ID,
        planId: PLAN_ID,
        plan: {
          id: PLAN_ID,
          slug: 'enterprise',
          name: 'Enterprise',
          description: null,
          isActive: true,
          creditPolicyDefaults: null,
          feeDefaults: [],
          meterCapDefaults: [],
          entitlements: { sso: true },
          createdAt: now,
          updatedAt: now,
        },
        effectiveFrom: now,
        effectiveTo: null,
        entitlementOverrides: { seats: 50 },
        isActive: true,
        createdAt: now,
        updatedAt: now,
      }),
      unassignPlanFromOrg: jest.fn(),
      resolveOrgEntitlements: jest.fn().mockImplementation(async (orgId: string) => ({
        orgId,
        planSlug: 'enterprise',
        entitlements: { sso: true, seats: 50 },
      })),
    },
    meters: {
      listMeters: jest.fn().mockResolvedValue([]),
      createMeter: jest.fn(),
      updateMeter: jest.fn(),
      listRateCards: jest.fn().mockResolvedValue([]),
      createRateCard: jest.fn(),
      getRateCardById: jest.fn(),
      publishRateCard: jest.fn(),
      retireRateCard: jest.fn(),
      simulateRateCard: jest.fn(),
    },
    meterEvents: { listForOrg: jest.fn().mockResolvedValue({ items: [], nextCursor: null }), record: jest.fn(), voidEvent: jest.fn() },
    meterCaps: { listForOrg: jest.fn().mockResolvedValue([]), create: jest.fn(), update: jest.fn(), remove: jest.fn() },
    meterFees: { listForOrg: jest.fn().mockResolvedValue([]), create: jest.fn(), update: jest.fn(), remove: jest.fn() },
    meterAgg: { buildOrgPeriodSummary: jest.fn() },
    meterAnalytics: { getMeterBreakdown: jest.fn(), getCrossOrgRatingSummary: jest.fn() },
    billingTargets: {
      listTargets: jest.fn().mockResolvedValue([]),
      getTargetById: jest.fn(),
      createTarget: jest.fn(),
      updateTarget: jest.fn(),
      deleteTarget: jest.fn(),
      preview: jest.fn(),
      submit: jest.fn(),
      listSubmissions: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      replaySubmission: jest.fn(),
    },
    billingExport: { listAll: jest.fn().mockResolvedValue({ items: [], nextCursor: null }), enqueueRerun: jest.fn(), currentMonthStart: jest.fn() },
    exportRunRepo: { findOne: jest.fn() },
    reservationRepo: { find: jest.fn().mockResolvedValue([]) },
    crossOrgCost: { build: jest.fn() },
    usageAgg: { getDailyRollups: jest.fn(), getBreakdownByDimension: jest.fn() },
    estimator: { estimate: jest.fn() },
    integrity: { run: jest.fn() },
    proposals: { createProposal: jest.fn(), registerExternalHandlers: jest.fn() },
    configDrafts: {
      listDrafts: jest.fn().mockResolvedValue([]),
      getDraftById: jest.fn().mockResolvedValue({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        kind: ConfigDraftKindENUM.ORG_DEAL,
        status: ConfigDraftStatusENUM.DRAFT,
        title: 'Acme SO-1',
        description: null,
        sourceSummary: 'SO-1',
        orgId: ORG_ID,
        payload: {},
        appliedSummary: null,
        createdBy: 'k-bill-admin',
        updatedBy: 'k-bill-admin',
        appliedBy: null,
        appliedAt: null,
        discardedAt: null,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }),
      createDraft: jest.fn().mockResolvedValue({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        kind: ConfigDraftKindENUM.ORG_DEAL,
        status: ConfigDraftStatusENUM.DRAFT,
        title: 'Acme SO-1',
        description: null,
        sourceSummary: 'SO-1',
        orgId: ORG_ID,
        payload: {},
        appliedSummary: null,
        createdBy: 'k-bill-admin',
        updatedBy: 'k-bill-admin',
        appliedBy: null,
        appliedAt: null,
        discardedAt: null,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }),
      updateDraft: jest.fn(),
      computeDiff: jest.fn().mockResolvedValue({
        draftId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        revision: 1,
        items: [],
        warnings: [],
        counts: { create: 0, update: 0, attach: 0, unchanged: 0 },
      }),
      discardDraft: jest.fn(),
      applyDraft: jest.fn().mockResolvedValue({
        dryRun: false,
        draft: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: ConfigDraftStatusENUM.APPLIED },
        appliedSummary: { orgId: ORG_ID },
      }),
    },
    configDraftSim: {
      simulate: jest.fn().mockResolvedValue({
        draftId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        currency: 'USD',
        creditPegMicroCents: null,
        period: 'MONTHLY',
        meterQuantities: {},
        aiCredits: '0',
        aiOverageCredits: '0',
        totals: {
          monthlyGrossCents: '10000',
          monthlyGrossUsd: '$100.00',
          monthlyDiscountCents: '0',
          monthlyDiscountUsd: '$0.00',
          monthlyNetCents: '10000',
          monthlyNetUsd: '$100.00',
          quarterlyGrossCents: '30000',
          quarterlyGrossUsd: '$300.00',
          quarterlyDiscountCents: '0',
          quarterlyDiscountUsd: '$0.00',
          quarterlyNetCents: '30000',
          quarterlyNetUsd: '$300.00',
          annualGrossCents: '120000',
          annualGrossUsd: '$1200.00',
          annualDiscountCents: '0',
          annualDiscountUsd: '$0.00',
          annualNetCents: '120000',
          annualNetUsd: '$1200.00',
          oneTimeGrossCents: '0',
          oneTimeGrossUsd: '$0.00',
          oneTimeDiscountCents: '0',
          oneTimeDiscountUsd: '$0.00',
          oneTimeNetCents: '0',
          oneTimeNetUsd: '$0.00',
        },
        lines: [],
        discountBreakdown: [],
        boundaryScenarios: [],
        warnings: [],
      }),
    },
  };
}

function buildTestingModule(
  mocks: ReturnType<typeof makeMockServices>,
  opts: { oauth?: { issuer: string; resource: string; jwksVerifier: JwksJwtVerifier }; customValidator?: McpAuthValidator } = {},
) {
  @Module({})
  class TestMcpAuthModule {
    static register(): DynamicModule {
      return {
        module: TestMcpAuthModule,
        global: true,
        providers: [
          { provide: ApiKeyService, useValue: mocks.apiKeys },
          ...(opts.customValidator ? [{ provide: MCP_AUTH_VALIDATOR, useValue: opts.customValidator }] : []),
          McpAuthService,
          McpScopeGuard,
        ],
        exports: [ApiKeyService, McpAuthService, McpScopeGuard],
      };
    }
  }

  const testAuthMod = TestMcpAuthModule.register();

  const mcpImport = opts.oauth
    ? McpModule.forRootAsync({
        path: 'v1/mcp',
        imports: [testAuthMod],
        inject: [McpAuthService],
        useFactory: (authService: McpAuthService) => {
          authService.configureJwtVerifierForTesting(opts.oauth!.jwksVerifier);
          return {
            name: 'token-svc-test',
            version: '0.1.0',
            auth: {
              verifier: authService,
              resource: opts.oauth!.resource,
              authorizationServers: [opts.oauth!.issuer],
              scopesSupported: [...TOKEN_MCP_SCOPES],
            },
            filter: async (primitives, serving) => {
              const principal = await authService.resolvePrincipalForServing(serving);
              if (!principal) return { tools: [], resources: [] };
              return {
                tools: primitives.tools.filter((t) =>
                  isPrincipalAuthorizedForScopes(principal, TOOL_SCOPE_REGISTRY.get(t.name)),
                ),
                resources: principal.scopes.has('token:admin:read') ? primitives.resources : [],
              };
            },
          };
        },
      })
    : McpModule.forRootAsync({
        path: 'v1/mcp',
        imports: [testAuthMod],
        inject: [McpAuthService],
        useFactory: (authService: McpAuthService) => ({
          name: 'token-svc-test',
          version: '0.1.0',
          filter: async (primitives, serving) => {
            const principal = await authService.resolvePrincipalForServing(serving);
            if (!principal) return { tools: [], resources: [] };
            return {
              tools: primitives.tools.filter((t) =>
                isPrincipalAuthorizedForScopes(principal, TOOL_SCOPE_REGISTRY.get(t.name)),
              ),
              resources: principal.scopes.has('token:admin:read') ? primitives.resources : [],
            };
          },
        }),
      });

  return Test.createTestingModule({
    imports: [testAuthMod, mcpImport],
    providers: [
      AiToolAuditInterceptor,
      { provide: CatalogService, useValue: mocks.catalog },
      { provide: CreditPricingService, useValue: mocks.pricing },
      { provide: CreditRateCardService, useValue: mocks.rateCards },
      { provide: CreditReconService, useValue: mocks.recon },
      { provide: OrganizationsService, useValue: mocks.orgs },
      { provide: CreditPolicyService, useValue: mocks.policy },
      { provide: PeriodCloseService, useValue: mocks.periodClose },
      { provide: CreditGrantService, useValue: mocks.grants },
      { provide: CreditLedgerService, useValue: mocks.ledger },
      { provide: WebhookDeliveriesService, useValue: mocks.webhooks },
      { provide: FeatureDefinitionsService, useValue: mocks.features },
      { provide: PlansService, useValue: mocks.plans },
      { provide: MetersService, useValue: mocks.meters },
      { provide: MeterEventsService, useValue: mocks.meterEvents },
      { provide: MeterCapService, useValue: mocks.meterCaps },
      { provide: OrgFeeSchedulesService, useValue: mocks.meterFees },
      { provide: MeterAggregationService, useValue: mocks.meterAgg },
      { provide: MeterAnalyticsService, useValue: mocks.meterAnalytics },
      { provide: BillingTargetsService, useValue: mocks.billingTargets },
      { provide: BillingExportService, useValue: mocks.billingExport },
      { provide: getRepositoryToken(BillingExportRun), useValue: mocks.exportRunRepo },
      { provide: getRepositoryToken(CreditReservation), useValue: mocks.reservationRepo },
      { provide: CrossOrgCostSummaryService, useValue: mocks.crossOrgCost },
      { provide: UsageAggregationService, useValue: mocks.usageAgg },
      { provide: CreditEstimateService, useValue: mocks.estimator },
      { provide: IntegrityCheckService, useValue: mocks.integrity },
      { provide: AiProposalService, useValue: mocks.proposals },
      { provide: ConfigDraftsService, useValue: mocks.configDrafts },
      { provide: ConfigDraftSimulatorService, useValue: mocks.configDraftSim },
      OrgAiTools,
      OrgMetersAiTools,
      AdminAiTools,
      AdminMetersBillingAiTools,
      McpCatalogCreditTools,
      McpOrgsOpsTools,
      McpPlansFeaturesTools,
      McpMetersBillingTools,
      McpConfigStudioResource,
      McpConfigStudioTools,
    ],
  }).compile();
}

async function connectMcpClient(
  app: INestApplicationContext,
  opts: { token?: string; headers?: Record<string, string> } = {},
): Promise<Client> {
  const http = app.get(McpHttpService, { strict: false });
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost/v1/mcp'), {
    fetch: (input, init) => {
      const req = new Request(input, init);
      if (!req.headers.has('host')) {
        req.headers.set('host', new URL(req.url).host);
      }
      const { pathname, search } = new URL(req.url);
      const platformRequest = {
        method: req.method,
        url: pathname + search,
        headers: Object.fromEntries(req.headers),
      };
      return http.fetch(req, { platformRequest });
    },
    requestInit: {
      headers: {
        ...(opts.headers ?? {}),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
    },
  });
  const client = new Client({ name: 'token-svc-mcp-test', version: '0.0.0' });
  await client.connect(transport);
  return client;
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const res = result as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  const text = res.content?.find((c) => c.type === 'text')?.text ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

describe('MCP Auth, RBAC, Audit & End-to-End Platform Config', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
    jest.restoreAllMocks();
  });

  it('registers EVERY McpRegistry tool in TOOL_SCOPE_REGISTRY', async () => {
    const mocks = makeMockServices();
    const moduleRef = await buildTestingModule(mocks);
    const app = await moduleRef.createNestApplication().init();
    const registry = moduleRef.get(McpRegistry);

    const registered = registry.tools.map((t) => t.name);
    expect(registered.length).toBe(142);
    const missing = registered.filter((name) => !TOOL_SCOPE_REGISTRY.has(name));
    expect(missing).toEqual([]);

    await app.close();
  });

  it('supports custom MCP_AUTH_VALIDATOR mode', async () => {
    process.env.MCP_AUTH_MODE = 'custom';
    const mocks = makeMockServices();
    const validator: McpAuthValidator = {
      validate: async (req) => {
        if (req.headers['x-host-actor'] === 'kf-admin-42') {
          return {
            actorId: 'kf-admin-42',
            authMode: 'custom',
            role: 'viewer',
            scopes: new Set(['token:admin:read']),
          };
        }
        return null;
      },
    };

    const moduleRef = await buildTestingModule(mocks, { customValidator: validator });
    const app = await moduleRef.createNestApplication().init();
    const client = await connectMcpClient(app, { headers: { 'x-host-actor': 'kf-admin-42' } });

    const { tools } = await client.listTools();
    const names = (tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain('token_svc_list_orgs');
    expect(names).not.toContain('token_svc_create_org');
    expect(names).not.toContain('token_svc_issue_credit_grant');

    const orgRes = await client.callTool({ name: 'token_svc_get_org', arguments: { orgId: ORG_ID } });
    expect(parseToolJson(orgRes)).toMatchObject({ id: ORG_ID, alertWebhookConfigured: true });
    expect(JSON.stringify(orgRes)).not.toContain('super-secret-webhook');

    await client.close();
    await app.close();
  });

  it('supports OAuth 2.1 / OIDC mode with RFC 9728 metadata, valid JWT, and insufficient scope enforcement', async () => {
    const issuer = 'https://idp.example.com';
    const resource = 'https://token-svc.example.com/v1/mcp';
    process.env.MCP_AUTH_MODE = 'oauth';
    process.env.MCP_OAUTH_ISSUER = issuer;
    process.env.MCP_OAUTH_RESOURCE = resource;

    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const jwk = { ...(publicKey.export({ format: 'jwk' }) as webcrypto.JsonWebKey), kid: 'k1', alg: 'EdDSA', use: 'sig' };
    const jwksVerifier = new JwksJwtVerifier({
      issuer,
      jwksUri: `${issuer}/jwks`,
      audience: resource,
      jwksFetcher: async () => ({ keys: [jwk] }),
    });

    const mocks = makeMockServices();
    const moduleRef = await buildTestingModule(mocks, { oauth: { issuer, resource, jwksVerifier } });
    const app = await moduleRef.createNestApplication().init();

    // Verify RFC 9728 protected resource metadata endpoint registered by McpHttpService.onModuleInit (socket-free for sandbox)
    const mcpHttp = moduleRef.get(McpHttpService);
    const expressApp = app.getHttpAdapter().getInstance() as {
      router?: { stack?: Array<{ route?: { path?: string; stack?: Array<{ handle: (req: unknown, res: unknown) => void }> } }> };
      _router?: { stack?: Array<{ route?: { path?: string; stack?: Array<{ handle: (req: unknown, res: unknown) => void }> } }> };
    };
    const stack = expressApp.router?.stack ?? expressApp._router?.stack ?? [];
    const wellKnownLayer = stack.find((l) => l.route?.path === '/.well-known/oauth-protected-resource');
    expect(wellKnownLayer).toBeDefined();
    let metaStatus = 0;
    let metaBody: { resource: string; authorization_servers: string[]; scopes_supported: string[] } | undefined;
    const headersMap = new Map<string, string>();
    const fakeRes = {
      set: (k: string, v: string) => {
        headersMap.set(k.toLowerCase(), v);
        return fakeRes;
      },
      getHeader: (k: string) => headersMap.get(k.toLowerCase()),
      setHeader: (k: string, v: string) => headersMap.set(k.toLowerCase(), v),
      status: (code: number) => {
        metaStatus = code;
        return fakeRes;
      },
      json: (body: typeof metaBody) => {
        metaBody = body;
        return fakeRes;
      },
      send: (body: typeof metaBody) => {
        metaBody = body;
        return fakeRes;
      },
    };
    wellKnownLayer!.route!.stack![0]!.handle({ method: 'GET', url: '/.well-known/oauth-protected-resource', headers: {} }, fakeRes);
    expect(metaStatus).toBe(200);
    expect(headersMap.get('access-control-allow-origin')).toBe('*');
    expect(metaBody).toMatchObject({
      resource,
      authorization_servers: [issuer],
      scopes_supported: [...TOKEN_MCP_SCOPES],
    });

    // Unauthenticated call gets 401 with WWW-Authenticate
    const unauthRes = await mcpHttp.fetch(
      new Request(resource, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('www-authenticate')).toContain('Bearer');

    // Valid viewer JWT sees read tools only and cannot call write tools
    const nowSec = Math.floor(Date.now() / 1000);
    const token = signEdJwt({ iss: issuer, aud: resource, sub: 'oauth-viewer', exp: nowSec + 300, scope: 'token:admin:read' }, privateKey);
    const client = await connectMcpClient(app, { token });
    const { tools } = await client.listTools();
    expect((tools as Array<{ name: string }>).some((t) => t.name === 'token_svc_get_credit_peg')).toBe(true);
    expect((tools as Array<{ name: string }>).some((t) => t.name === 'token_svc_set_credit_peg')).toBe(false);

    const peg = parseToolJson(await client.callTool({ name: 'token_svc_get_credit_peg', arguments: {} }));
    expect(peg).toEqual({ creditValueMicroCents: '1000' });

    await expect(
      client.callTool({
        name: 'token_svc_set_credit_peg',
        arguments: { creditValueMicroCents: '2000', effectiveFrom: '2026-12-26T00:00:00Z' },
      }),
    ).rejects.toThrow(/Tool token_svc_set_credit_peg not found/);

    await client.close();
    await app.close();
  });

  it('enforces standalone RBAC roles (org_viewer, viewer, operator, billing_admin), org pinning, and MCP_ADMIN_READONLY', async () => {
    process.env.MCP_AUTH_MODE = 'standalone';
    const mocks = makeMockServices();
    mocks.apiKeys.verify.mockImplementation(async (key: string) => {
      if (key === 'tok_live_orgviewer') return { id: 'k-org', scope: 'org', orgId: ORG_ID, mcpRole: 'org_viewer', mcpScopes: null };
      if (key === 'tok_admin_viewer') return { id: 'k-view', scope: 'admin', orgId: null, mcpRole: 'viewer', mcpScopes: null };
      if (key === 'tok_admin_operator') return { id: 'k-op', scope: 'admin', orgId: null, mcpRole: 'operator', mcpScopes: null };
      if (key === 'tok_admin_billing') return { id: 'k-bill', scope: 'admin', orgId: null, mcpRole: 'billing_admin', mcpScopes: null };
      return null;
    });

    const moduleRef = await buildTestingModule(mocks);
    const app = await moduleRef.createNestApplication().init();

    // org_viewer pinned to ORG_ID
    const orgClient = await connectMcpClient(app, { headers: { authorization: 'Bearer tok_live_orgviewer' } });
    const orgTools = ((await orgClient.listTools()).tools as Array<{ name: string }>).map((t) => t.name);
    expect(orgTools).toContain('org_get_entitlements');
    expect(orgTools).not.toContain('token_svc_list_orgs');
    const ent = parseToolJson(await orgClient.callTool({ name: 'org_get_entitlements', arguments: {} }));
    expect(ent.orgId).toBe(ORG_ID);
    expect(mocks.plans.resolveOrgEntitlements).toHaveBeenCalledWith(ORG_ID);
    await orgClient.close();

    // viewer sees read-only admin tools
    const viewClient = await connectMcpClient(app, { headers: { authorization: 'Bearer tok_admin_viewer' } });
    const viewTools = ((await viewClient.listTools()).tools as Array<{ name: string }>).map((t) => t.name);
    expect(viewTools).toContain('token_svc_list_orgs');
    expect(viewTools).not.toContain('token_svc_create_org');
    expect(viewTools).not.toContain('token_svc_issue_credit_grant');
    await viewClient.close();

    // operator sees read + write, NOT billing
    const opClient = await connectMcpClient(app, { headers: { authorization: 'Bearer tok_admin_operator' } });
    const opTools = ((await opClient.listTools()).tools as Array<{ name: string }>).map((t) => t.name);
    expect(opTools).toContain('token_svc_create_org');
    expect(opTools).not.toContain('token_svc_issue_credit_grant');
    await opClient.close();

    // MCP_ADMIN_READONLY=true clamps billing_admin to token:admin:read
    process.env.MCP_ADMIN_READONLY = 'true';
    const roClient = await connectMcpClient(app, { headers: { authorization: 'Bearer tok_admin_billing' } });
    const roTools = ((await roClient.listTools()).tools as Array<{ name: string }>).map((t) => t.name);
    expect(roTools).toContain('token_svc_list_orgs');
    expect(roTools).not.toContain('token_svc_create_org');
    expect(roTools).not.toContain('token_svc_issue_credit_grant');
    await roClient.close();

    await app.close();
  });

  it('runs end-to-end platform config workflow and logs structured audit entries without secrets', async () => {
    process.env.MCP_AUTH_MODE = 'standalone';
    delete process.env.MCP_ADMIN_READONLY;
    const logSpy = jest.spyOn(Logger.prototype, 'log');

    const mocks = makeMockServices();
    mocks.apiKeys.verify.mockResolvedValue({
      id: 'k-bill-admin',
      scope: 'admin',
      orgId: null,
      mcpRole: 'billing_admin',
      mcpScopes: null,
    });

    const moduleRef: TestingModule = await buildTestingModule(mocks);
    const app = await moduleRef.createNestApplication().init();
    const client = await connectMcpClient(app, { headers: { 'x-admin-key': 'tok_admin_super' } });

    // 1. Create LLM
    const llm = parseToolJson(await client.callTool({ name: 'token_svc_create_llm', arguments: { slug: 'anthropic', displayName: 'Anthropic' } }));
    expect(llm.slug).toBe('anthropic');

    // 2. Create model
    const model = parseToolJson(await client.callTool({ name: 'token_svc_create_model', arguments: { llmSlug: 'anthropic', slug: 'claude-sonnet-4', displayName: 'Claude Sonnet 4' } }));
    expect(model.id).toBe(MODEL_ID);

    // 3. Set price
    const price = parseToolJson(
      await client.callTool({
        name: 'token_svc_set_model_price',
        arguments: {
          modelId: MODEL_ID,
          inputMicroCentsPerToken: '300',
          outputMicroCentsPerToken: '1500',
          cacheWriteMicroCentsPerToken: '375',
          cacheReadMicroCentsPerToken: '30',
        },
      }),
    );
    expect(price.inputMicroCentsPerToken).toBe('300');

    // 4. Create feature
    const feature = parseToolJson(await client.callTool({ name: 'token_svc_create_feature', arguments: { key: 'sso', name: 'SSO', valueType: 'boolean', defaultValue: false } }));
    expect(feature.key).toBe('sso');

    // 5. Create plan
    const plan = parseToolJson(await client.callTool({ name: 'token_svc_create_plan', arguments: { slug: 'enterprise', name: 'Enterprise', entitlements: { sso: true } } }));
    expect(plan.id).toBe(PLAN_ID);

    // 6. Create org
    const org = parseToolJson(await client.callTool({ name: 'token_svc_create_org', arguments: { name: 'Acme AI' } }));
    expect(org.id).toBe(ORG_ID);

    // 7. Assign plan with entitlementOverrides
    const assigned = parseToolJson(
      await client.callTool({
        name: 'token_svc_assign_org_plan',
        arguments: { orgId: ORG_ID, planId: PLAN_ID, entitlementOverrides: { seats: 50 } },
      }),
    );
    expect(assigned.entitlementOverrides).toEqual({ seats: 50 });

    // 8. Inspect resolved entitlements
    const resolved = parseToolJson(await client.callTool({ name: 'token_svc_get_org_entitlements', arguments: { orgId: ORG_ID } }));
    expect(resolved.entitlements).toEqual({ sso: true, seats: 50 });

    // 9. Dry-run + real credit grant with idempotencyKey
    const dryGrant = parseToolJson(
      await client.callTool({
        name: 'token_svc_issue_credit_grant',
        arguments: { orgId: ORG_ID, amountCredits: '500', idempotencyKey: 'grant-1', reason: 'initial seed', dryRun: true },
      }),
    );
    expect(dryGrant.dryRun).toBe(true);
    expect(dryGrant.projectedGrantedCredits).toBe('700');
    expect(mocks.grants.grant).not.toHaveBeenCalled();

    const realGrant = parseToolJson(
      await client.callTool({
        name: 'token_svc_issue_credit_grant',
        arguments: { orgId: ORG_ID, amountCredits: '500', idempotencyKey: 'grant-1', reason: 'initial seed' },
      }),
    );
    expect(realGrant.id).toBe(GRANT_ID);
    expect(mocks.grants.grant).toHaveBeenCalledTimes(1);

    // 10. Issue org API key (default redacted vs opt-in plaintext)
    const redactedKey = parseToolJson(await client.callTool({ name: 'token_svc_issue_org_api_key', arguments: { orgId: ORG_ID, name: 'default-key' } }));
    expect(redactedKey.plaintext).toBe('[REDACTED]');
    expect(redactedKey.plaintextReturned).toBe(false);

    const optInKey = parseToolJson(
      await client.callTool({
        name: 'token_svc_issue_org_api_key',
        arguments: { orgId: ORG_ID, name: 'plaintext-key', returnPlaintextKey: true },
      }),
    );
    expect(optInKey.plaintext).toBe('tok_live_secret_once_999');
    expect(optInKey.sensitive).toBe(true);
    expect(typeof optInKey.warning).toBe('string');

    // Audit log assertions
    const auditLogs = logSpy.mock.calls
      .filter((call) => call[1] === 'mcp.tool.call')
      .map((call) => call[0] as Record<string, unknown>);
    const dryGrantLog = auditLogs.find((e) => e.tool === 'token_svc_issue_credit_grant' && e.dryRun === true);
    expect(dryGrantLog).toMatchObject({
      transport: 'mcp',
      actorId: 'k-bill-admin',
      authMode: 'api_key',
      role: 'billing_admin',
      dryRun: true,
      ok: true,
    });
    expect(JSON.stringify(auditLogs)).not.toContain('tok_live_secret_once_999');
    expect(JSON.stringify(auditLogs)).not.toContain('tok_admin_super');

    await client.close();
    await app.close();
  });

  it('serves Pricing Studio MCP App resource to admin callers and hides it from org callers', async () => {
    process.env.MCP_AUTH_MODE = 'standalone';
    const mocks = makeMockServices();
    mocks.apiKeys.verify.mockImplementation(async (tok: string) => {
      if (tok === 'tok_admin_studio') {
        return { id: 'k-bill-admin', scope: 'admin', orgId: null, mcpRole: 'billing_admin', mcpScopes: null };
      }
      if (tok === 'tok_live_org_studio') {
        return { id: 'k-org-1', scope: 'org', orgId: ORG_ID, mcpRole: 'org_viewer', mcpScopes: null };
      }
      return null;
    });

    const moduleRef = await buildTestingModule(mocks);
    const app = await moduleRef.createNestApplication().init();

    const orgClient = await connectMcpClient(app, { token: 'tok_live_org_studio' });
    await expect(orgClient.listResources()).rejects.toThrow(/Method not found|-32601/);
    await orgClient.close();

    const adminClient = await connectMcpClient(app, { token: 'tok_admin_studio' });
    const adminRes = await adminClient.listResources();
    expect(adminRes.resources.some((r) => r.uri === CONFIG_STUDIO_RESOURCE_URI)).toBe(true);

    const read = await adminClient.readResource({ uri: CONFIG_STUDIO_RESOURCE_URI });
    const first = read.contents[0] as { uri: string; mimeType?: string; text?: string };
    expect(first.mimeType).toBe('text/html;profile=mcp-app');
    expect(first.text).toContain('Token Service Pricing Studio');

    const staged = await adminClient.callTool({
      name: 'token_svc_stage_org_deal_draft',
      arguments: { title: 'Acme SO-1', orgId: ORG_ID, sourceSummary: 'SO-1' },
    });
    expect(staged.isError).toBeFalsy();
    const sc = (staged as { structuredContent?: { activeDraft?: { id: string } } }).structuredContent;
    expect(sc?.activeDraft?.id).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

    const sim = await adminClient.callTool({
      name: 'token_svc_app_simulate_config_draft',
      arguments: { draftId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', meterQuantities: { seats: '10' } },
    });
    expect(sim.isError).toBeFalsy();

    const applied = await adminClient.callTool({
      name: 'token_svc_app_apply_config_draft',
      arguments: { draftId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    });
    expect(applied.isError).toBeFalsy();
    expect(mocks.configDrafts.applyDraft).toHaveBeenCalledTimes(1);

    await adminClient.close();
    await app.close();
  });
});
