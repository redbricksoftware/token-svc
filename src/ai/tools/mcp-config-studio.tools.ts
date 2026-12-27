import { Injectable, UseGuards, UseInterceptors } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import {
  BillingModeENUM,
  ChargeCadenceENUM,
  ChargeKindENUM,
  CreditBillingPeriodENUM,
  DiscountCompoundModeENUM,
  DiscountCreditImpactENUM,
  DiscountDurationTypeENUM,
  DiscountScopeTypeENUM,
  DiscountStackingModeENUM,
  DiscountTypeENUM,
  MeterAggregationENUM,
  MeterCapWindowENUM,
  PricingModelENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import { z } from 'zod';
import {
  ConfigDraftKindENUM,
  ConfigDraftStatusENUM,
  toConfigDraftDTO,
  type ConfigDraftDTO,
  type ConfigDraftDiffDTO,
  type ConfigDraftPayload,
  type ConfigDraftSimulationResultDTO,
} from '../../config-drafts/dto/config-drafts.dto.js';
import type { ConfigDraft } from '../../config-drafts/entities/config-draft.entity.js';
import { ConfigDraftSimulatorService } from '../../config-drafts/services/config-draft-simulator.service.js';
import { ConfigDraftsService } from '../../config-drafts/services/config-drafts.service.js';
import { FeatureValueTypeENUM } from '../../plans/entities/feature-definition.entity.js';
import { AiToolAuditInterceptor } from '../interceptors/ai-tool-audit.interceptor.js';
import { CONFIG_STUDIO_RESOURCE_URI } from '../mcp-app/mcp-config-studio.resource.js';
import { McpScopes, type McpRequestLike } from '../mcp/mcp-auth.types.js';
import { McpScopeGuard } from '../mcp/mcp-scope.guard.js';

export const STUDIO_PANE_META = {
  ui: { resourceUri: CONFIG_STUDIO_RESOURCE_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Pricing Studio', hideFloatingComposer: true },
      { type: 'global', title: 'Pricing Studio' },
    ],
  },
};

export const STUDIO_VIEW_META = {
  ui: { resourceUri: CONFIG_STUDIO_RESOURCE_URI },
  'com.google.antigravity/ui': {
    entrypoints: [{ type: 'aux_pane', title: 'Pricing Studio', hideFloatingComposer: true }],
  },
};

export const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

function actorIdFromCtx(ctx?: McpContext): string {
  const req = ctx?.request as McpRequestLike | undefined;
  return req?.mcpPrincipal?.actorId ?? req?.apiKeyId ?? 'unknown';
}

const EntitlementValueSchema = z.union([z.boolean(), z.number(), z.string()]);
const FeatureValueSchema = z.union([z.boolean(), z.number(), z.string(), z.array(z.string())]);

const PricingTierSchema = z.object({
  upToUnitsMicro: z.string().regex(/^\d+$/).nullable(),
  unitPriceMicroCents: z.string().regex(/^\d+$/),
  flatFeeCents: z.string().regex(/^\d+$/).optional(),
});

const CreditPolicyDefaultsSchema = z.object({
  billingMode: z.nativeEnum(BillingModeENUM).optional(),
  billingPeriod: z.nativeEnum(CreditBillingPeriodENUM).optional(),
  allotmentCredits: z.string().regex(/^\d+$/).optional(),
  overageCapCredits: z.string().regex(/^\d+$/).nullable().optional(),
  rolloverPercent: z.number().int().min(0).max(100).optional(),
  thresholdPercents: z.array(z.number().int().min(1).max(100)).max(10).optional(),
  negotiatedOverageRateMicroCents: z.string().regex(/^\d+$/).nullable().optional(),
  dailyCutoffCredits: z.string().regex(/^\d+$/).nullable().optional(),
  weeklyCutoffCredits: z.string().regex(/^\d+$/).nullable().optional(),
  dailyWarningCredits: z.string().regex(/^\d+$/).nullable().optional(),
  weeklyWarningCredits: z.string().regex(/^\d+$/).nullable().optional(),
  metered: z.boolean().optional(),
});

const FeeDefaultSchema = z.object({
  kind: z.nativeEnum(ChargeKindENUM),
  cadence: z.nativeEnum(ChargeCadenceENUM),
  sku: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  amountCents: z.string().regex(/^\d+$/),
  currency: z.string().max(8).optional(),
  featureKey: z.string().max(64).nullable().optional(),
});

const MeterCapDefaultSchema = z.object({
  meterSlug: z.string().min(1).max(64),
  window: z.nativeEnum(MeterCapWindowENUM),
  dimensionKey: z.string().max(128).nullable().optional(),
  dimensionValue: z.string().max(200).nullable().optional(),
  softCap: z.string().nullable().optional(),
  hardCap: z.string().nullable().optional(),
  thresholdPercents: z.array(z.number().int().min(1).max(100)).max(10).optional(),
  enforceHardCap: z.boolean().optional(),
});

const DiscountInputSchema = z.object({
  templateId: z.string().uuid().optional(),
  templateCode: z.string().max(64).optional(),
  code: z.string().max(64).nullable().optional(),
  name: z.string().min(1).max(160).optional(),
  description: z.string().nullable().optional(),
  discountType: z.nativeEnum(DiscountTypeENUM).optional(),
  percentBps: z.number().int().min(1).max(10000).nullable().optional(),
  amountCents: z.string().regex(/^\d+$/).nullable().optional(),
  bonusQuantityMicro: z.string().regex(/^\d+$/).nullable().optional(),
  overrideUnitPriceMicroCents: z.string().regex(/^\d+$/).nullable().optional(),
  currency: z.string().max(8).optional(),
  scopeType: z.nativeEnum(DiscountScopeTypeENUM).optional(),
  scopeTargets: z.record(z.string(), z.unknown()).optional(),
  maxDiscountCentsPerPeriod: z.string().regex(/^\d+$/).nullable().optional(),
  maxTotalDiscountCents: z.string().regex(/^\d+$/).nullable().optional(),
  minSubtotalCents: z.string().regex(/^\d+$/).nullable().optional(),
  stackingMode: z.nativeEnum(DiscountStackingModeENUM).optional(),
  compoundMode: z.nativeEnum(DiscountCompoundModeENUM).optional(),
  applyOrder: z.number().int().min(0).max(1000).optional(),
  appliesToCustomRates: z.boolean().optional(),
  creditImpact: z.nativeEnum(DiscountCreditImpactENUM).optional(),
  durationType: z.nativeEnum(DiscountDurationTypeENUM).optional(),
  durationPeriods: z.number().int().min(1).max(1200).nullable().optional(),
  effectiveFrom: z.string().optional(),
  effectiveTo: z.string().nullable().optional(),
  keepOnPlanChange: z.boolean().optional(),
  reason: z.string().max(500).nullable().optional(),
  externalRef: z.string().max(128).nullable().optional(),
});

const DraftMeterSchema = z.object({
  slug: z.string().min(1).max(64),
  displayName: z.string().min(1).max(128),
  unit: z.string().min(1).max(64),
  aggregation: z.nativeEnum(MeterAggregationENUM),
  description: z.string().max(2000).nullable().optional(),
  featureKey: z.string().max(64).nullable().optional(),
  rateCard: z
    .object({
      version: z.string().min(1).max(32),
      pricingModel: z.nativeEnum(PricingModelENUM),
      currency: z.string().max(8).optional(),
      unitPriceMicroCents: z.string().regex(/^\d+$/).optional(),
      packageSizeMicro: z.string().regex(/^\d+$/).nullable().optional(),
      includedQuantity: z.string().optional(),
      minimumChargeCents: z.string().regex(/^\d+$/).nullable().optional(),
      maximumChargeCents: z.string().regex(/^\d+$/).nullable().optional(),
      tiers: z.array(PricingTierSchema).nullable().optional(),
      publishImmediately: z.boolean().optional(),
    })
    .nullable()
    .optional(),
});

const DefaultSimulationSchema = z.object({
  period: z.enum(['MONTHLY', 'QUARTERLY', 'ANNUALLY']).optional(),
  meterQuantities: z.record(z.string(), z.string()).optional(),
  aiCredits: z.string().optional(),
  aiOverageCredits: z.string().optional(),
});

const OpenStudioSchema = z.object({
  draftId: z.string().uuid().optional(),
});

const StageSetupDraftSchema = z.object({
  draftId: z.string().uuid().optional(),
  expectedRevision: z.number().int().min(1).optional(),
  title: z.string().min(1).max(200),
  description: z.string().max(2000).nullable().optional(),
  sourceSummary: z.string().max(4000).nullable().optional(),
  creditPegMicroCents: z.string().regex(/^\d+$/).nullable().optional(),
  aiEnabled: z.boolean().optional(),
  creditRateCard: z
    .object({
      slug: z.string().min(1).max(64),
      version: z.string().min(1).max(32),
      llmSlug: z.string().min(1).max(64),
      modelSlug: z.string().min(1).max(128),
      inPerCredit: z.number().positive(),
      outPerCredit: z.number().positive(),
      cacheReadPerCredit: z.number().nonnegative(),
      cacheWritePerCredit: z.number().nonnegative(),
      marginFloorBps: z.number().int().min(10000).optional(),
      marginTargetBps: z.number().int().min(10000).optional(),
      rateChangeNote: z.string().max(500).nullable().optional(),
      publishImmediately: z.boolean().optional(),
    })
    .nullable()
    .optional(),
  features: z
    .array(
      z.object({
        key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
        name: z.string().min(1).max(160),
        description: z.string().max(2000).nullable().optional(),
        valueType: z.nativeEnum(FeatureValueTypeENUM),
        options: z.array(z.string()).max(100).optional(),
        defaultValue: FeatureValueSchema.nullable().optional(),
      }),
    )
    .optional(),
  meters: z.array(DraftMeterSchema).optional(),
  plan: z
    .object({
      slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
      name: z.string().min(1).max(160),
      description: z.string().max(2000).nullable().optional(),
      creditPolicyDefaults: CreditPolicyDefaultsSchema.nullable().optional(),
      feeDefaults: z.array(FeeDefaultSchema).max(50).optional(),
      meterCapDefaults: z.array(MeterCapDefaultSchema).max(50).optional(),
      entitlements: z.record(z.string(), EntitlementValueSchema).optional(),
    })
    .nullable()
    .optional(),
  defaultSimulation: DefaultSimulationSchema.optional(),
});

const StageOrgDealDraftSchema = z.object({
  draftId: z.string().uuid().optional(),
  expectedRevision: z.number().int().min(1).optional(),
  title: z.string().min(1).max(200),
  description: z.string().max(2000).nullable().optional(),
  sourceSummary: z.string().max(4000).nullable().optional(),
  orgId: z.string().uuid().nullable().optional(),
  orgName: z.string().min(1).max(200).nullable().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  planId: z.string().uuid().nullable().optional(),
  planSlug: z.string().max(64).nullable().optional(),
  effectiveFrom: z.string().nullable().optional(),
  applyDefaults: z.boolean().optional(),
  entitlementOverrides: z.record(z.string(), EntitlementValueSchema).optional(),
  preserveExistingDiscounts: z.boolean().optional(),
  creditPolicyOverrides: CreditPolicyDefaultsSchema.nullable().optional(),
  customFeeSchedules: z
    .array(
      FeeDefaultSchema.extend({
        effectiveFrom: z.string().optional(),
        effectiveTo: z.string().nullable().optional(),
      }),
    )
    .optional(),
  customMeterCaps: z.array(MeterCapDefaultSchema).optional(),
  meters: z.array(DraftMeterSchema).optional(),
  discounts: z.array(DiscountInputSchema).optional(),
  creditGrants: z
    .array(
      z.object({
        amountCredits: z.string().regex(/^-?\d+$/),
        reason: z.string().min(1).max(500),
        idempotencyKey: z.string().max(200).optional(),
      }),
    )
    .optional(),
  defaultSimulation: DefaultSimulationSchema.optional(),
});

const ListDraftsSchema = z.object({
  status: z.nativeEnum(ConfigDraftStatusENUM).optional(),
  kind: z.nativeEnum(ConfigDraftKindENUM).optional(),
  orgId: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const DraftIdSchema = z.object({
  draftId: z.string().uuid(),
});

const ApplyDraftSchema = z.object({
  draftId: z.string().uuid(),
  expectedRevision: z.number().int().min(1).optional(),
  dryRun: z.boolean().optional(),
});

const AppSimulateSchema = z.object({
  draftId: z.string().uuid(),
  period: z.enum(['MONTHLY', 'QUARTERLY', 'ANNUALLY']).optional(),
  meterQuantities: z.record(z.string(), z.string()).optional(),
  aiCredits: z.string().optional(),
  aiOverageCredits: z.string().optional(),
});

const AppUpdateDraftSchema = z.object({
  draftId: z.string().uuid(),
  expectedRevision: z.number().int().min(1).optional(),
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
  sourceSummary: z.string().max(4000).nullable().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

@Injectable()
@UseGuards(McpScopeGuard)
@UseInterceptors(AiToolAuditInterceptor)
export class McpConfigStudioTools {
  constructor(
    private readonly drafts: ConfigDraftsService,
    private readonly simulator: ConfigDraftSimulatorService,
  ) {}

  private async buildStudioResult(
    activeDraft: ConfigDraft | null,
    summaryPrefix: string,
    extra?: { appliedReceipt?: Record<string, unknown> | null; diffOverride?: ConfigDraftDiffDTO },
  ) {
    const allDrafts = await this.drafts.listDrafts({ limit: 50 });
    const draftDtos: ConfigDraftDTO[] = allDrafts.map(toConfigDraftDTO);
    if (!activeDraft) {
      return {
        content: [
          {
            type: 'text',
            text: `${summaryPrefix} (${draftDtos.length} draft(s) available).`,
          },
        ],
        structuredContent: {
          activeDraft: null,
          diff: null,
          simulation: null,
          drafts: draftDtos,
        },
      };
    }

    const diff = extra?.diffOverride ?? (await this.drafts.computeDiff(activeDraft));
    const simulation: ConfigDraftSimulationResultDTO = await this.simulator.simulate(activeDraft);
    const activeDto = toConfigDraftDTO(activeDraft);
    const text = [
      `${summaryPrefix}: **${activeDto.title}** (draft \`${activeDto.id}\`, v${activeDto.revision}, status \`${activeDto.status}\`).`,
      `Changes: ${diff.counts.create} create, ${diff.counts.update} update, ${diff.counts.attach} attach, ${diff.counts.unchanged} unchanged.`,
      `Simulated totals: **${simulation.totals.monthlyNetUsd}/mo** · ${simulation.totals.quarterlyNetUsd}/qtr · **${simulation.totals.annualNetUsd}/yr** (savings: ${simulation.totals.monthlyDiscountUsd}/mo).`,
    ].join('\n');

    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        activeDraft: activeDto,
        diff,
        simulation,
        drafts: draftDtos,
        ...(extra?.appliedReceipt !== undefined ? { appliedReceipt: extra.appliedReceipt } : {}),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Model-visible tools (7)
  // ---------------------------------------------------------------------------

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_open_config_studio',
    title: 'Pricing Studio',
    description:
      'Open the interactive Pricing & Configuration Studio UI to review drafts, inspect diffs, and run Gross-to-Net pricing & discount calculations.',
    inputSchema: OpenStudioSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: STUDIO_PANE_META,
  })
  async openConfigStudio(input: z.infer<typeof OpenStudioSchema>) {
    const target: ConfigDraft | null = input.draftId
      ? await this.drafts.getDraftById(input.draftId)
      : ((await this.drafts.listDrafts({ status: ConfigDraftStatusENUM.DRAFT, limit: 1 }))[0] ?? null);
    return this.buildStudioResult(target, target ? 'Opened Pricing Studio' : 'Pricing Studio ready');
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_stage_setup_draft',
    title: 'Stage Setup Draft',
    description:
      'Stage or update a PLATFORM_SETUP draft (credit peg, credit rate card, features, meters/tiers, plan/fees/caps) WITHOUT mutating live config, and open it in Pricing Studio for review and simulation.',
    inputSchema: StageSetupDraftSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: STUDIO_VIEW_META,
  })
  async stageSetupDraft(input: z.infer<typeof StageSetupDraftSchema>, ctx?: McpContext) {
    const actorId = actorIdFromCtx(ctx);
    const payload: ConfigDraftPayload = {
      creditPegMicroCents: input.creditPegMicroCents,
      aiEnabled: input.aiEnabled,
      creditRateCard: input.creditRateCard,
      features: input.features,
      meters: input.meters,
      plan: input.plan,
      defaultSimulation: input.defaultSimulation,
    };
    const draft = input.draftId
      ? await this.drafts.updateDraft(
          input.draftId,
          {
            title: input.title,
            description: input.description,
            sourceSummary: input.sourceSummary,
            expectedRevision: input.expectedRevision,
            payload,
          },
          actorId,
        )
      : await this.drafts.createDraft(
          {
            kind: ConfigDraftKindENUM.PLATFORM_SETUP,
            title: input.title,
            description: input.description,
            sourceSummary: input.sourceSummary,
            payload,
          },
          actorId,
        );
    return this.buildStudioResult(draft, input.draftId ? 'Updated setup draft' : 'Staged setup draft');
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_stage_org_deal_draft',
    title: 'Stage Client Deal Draft',
    description:
      'Stage or update an ORG_DEAL draft from a sales order or prompt (new or existing org, plan assignment, overrides, custom fees/caps/meters, discounts, credit grants) WITHOUT mutating live config, and open it in Pricing Studio.',
    inputSchema: StageOrgDealDraftSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: STUDIO_VIEW_META,
  })
  async stageOrgDealDraft(input: z.infer<typeof StageOrgDealDraftSchema>, ctx?: McpContext) {
    const actorId = actorIdFromCtx(ctx);
    const payload: ConfigDraftPayload = {
      meters: input.meters,
      orgDeal: {
        orgId: input.orgId,
        orgName: input.orgName,
        currency: input.currency,
        planId: input.planId,
        planSlug: input.planSlug,
        effectiveFrom: input.effectiveFrom,
        applyDefaults: input.applyDefaults,
        entitlementOverrides: input.entitlementOverrides,
        preserveExistingDiscounts: input.preserveExistingDiscounts,
        creditPolicyOverrides: input.creditPolicyOverrides,
        customFeeSchedules: input.customFeeSchedules,
        customMeterCaps: input.customMeterCaps,
        discounts: input.discounts,
        creditGrants: input.creditGrants,
      },
      defaultSimulation: input.defaultSimulation,
    };
    const draft = input.draftId
      ? await this.drafts.updateDraft(
          input.draftId,
          {
            title: input.title,
            description: input.description,
            sourceSummary: input.sourceSummary,
            expectedRevision: input.expectedRevision,
            payload,
          },
          actorId,
        )
      : await this.drafts.createDraft(
          {
            kind: ConfigDraftKindENUM.ORG_DEAL,
            title: input.title,
            description: input.description,
            sourceSummary: input.sourceSummary,
            orgId: input.orgId ?? null,
            payload,
          },
          actorId,
        );
    return this.buildStudioResult(draft, input.draftId ? 'Updated client deal draft' : 'Staged client deal draft');
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_config_drafts',
    description: 'List persisted configuration drafts (platform setups and client deals).',
    inputSchema: ListDraftsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listConfigDrafts(input: z.infer<typeof ListDraftsSchema>) {
    const rows = await this.drafts.listDrafts(input);
    return { items: rows.map(toConfigDraftDTO), nextCursor: null };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_config_draft',
    description: 'Load a configuration draft with diff and simulation in Pricing Studio.',
    inputSchema: DraftIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: STUDIO_VIEW_META,
  })
  async getConfigDraft(input: z.infer<typeof DraftIdSchema>) {
    const draft = await this.drafts.getDraftById(input.draftId);
    return this.buildStudioResult(draft, 'Loaded configuration draft');
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_discard_config_draft',
    description: 'Discard a pending configuration draft without applying any live changes.',
    inputSchema: DraftIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async discardConfigDraft(input: z.infer<typeof DraftIdSchema>, ctx?: McpContext) {
    const discarded = await this.drafts.discardDraft(input.draftId, actorIdFromCtx(ctx));
    return toConfigDraftDTO(discarded);
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_apply_config_draft',
    description: 'Apply a verified configuration draft live (supports dryRun and optimistic expectedRevision).',
    inputSchema: ApplyDraftSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: STUDIO_VIEW_META,
  })
  async applyConfigDraft(input: z.infer<typeof ApplyDraftSchema>, ctx?: McpContext) {
    const result = await this.drafts.applyDraft(input.draftId, actorIdFromCtx(ctx), {
      expectedRevision: input.expectedRevision,
      dryRun: input.dryRun,
    });
    const draft = await this.drafts.getDraftById(input.draftId);
    return this.buildStudioResult(
      draft,
      result.dryRun ? 'Dry-run preview of draft apply' : 'Applied configuration draft live',
      {
        diffOverride: result.diff,
        appliedReceipt: result.appliedSummary ?? null,
      },
    );
  }

  // ---------------------------------------------------------------------------
  // App-only tools (5) — hidden from model, callable only by Pricing Studio UI
  // ---------------------------------------------------------------------------

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_app_load_draft',
    description: 'App-only: load a draft, diff, simulation, and draft list for Pricing Studio.',
    inputSchema: DraftIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  })
  async appLoadDraft(input: z.infer<typeof DraftIdSchema>) {
    const draft = await this.drafts.getDraftById(input.draftId);
    return this.buildStudioResult(draft, 'Loaded draft');
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_app_simulate_config_draft',
    description: 'App-only: run authoritative Gross-to-Net simulation with live calculator quantities.',
    inputSchema: AppSimulateSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  })
  async appSimulateConfigDraft(input: z.infer<typeof AppSimulateSchema>) {
    const draft = await this.drafts.getDraftById(input.draftId);
    const { draftId: _draftId, ...simInput } = input;
    const simulation = await this.simulator.simulate(draft, simInput);
    return {
      content: [{ type: 'text', text: `Simulated ${simulation.totals.monthlyNetUsd}/mo.` }],
      structuredContent: { simulation },
    };
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_app_update_config_draft',
    description: 'App-only: save inline edits from Pricing Studio back to the persisted draft.',
    inputSchema: AppUpdateDraftSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_META,
  })
  async appUpdateConfigDraft(input: z.infer<typeof AppUpdateDraftSchema>, ctx?: McpContext) {
    const updated = await this.drafts.updateDraft(
      input.draftId,
      {
        expectedRevision: input.expectedRevision,
        title: input.title,
        description: input.description,
        sourceSummary: input.sourceSummary,
        payload: input.payload as ConfigDraftPayload | undefined,
      },
      actorIdFromCtx(ctx),
    );
    return this.buildStudioResult(updated, 'Saved draft edits');
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_app_apply_config_draft',
    description: 'App-only: apply the reviewed draft live from Pricing Studio.',
    inputSchema: ApplyDraftSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_META,
  })
  async appApplyConfigDraft(input: z.infer<typeof ApplyDraftSchema>, ctx?: McpContext) {
    return this.applyConfigDraft(input, ctx);
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_app_discard_config_draft',
    description: 'App-only: discard the reviewed draft from Pricing Studio.',
    inputSchema: DraftIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  })
  async appDiscardConfigDraft(input: z.infer<typeof DraftIdSchema>, ctx?: McpContext) {
    const discarded = await this.drafts.discardDraft(input.draftId, actorIdFromCtx(ctx));
    return this.buildStudioResult(discarded, 'Discarded draft');
  }
}
