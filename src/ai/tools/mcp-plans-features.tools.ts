import { BadRequestException, ForbiddenException, Injectable, Optional, UnauthorizedException, UseGuards, UseInterceptors } from '@nestjs/common';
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
  MeterCapWindowENUM,
  OrgDiscountStatusENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import { z } from 'zod';
import {
  toDiscountTemplateDTO,
  toOrgDiscountApplicationDTO,
  toOrgDiscountDTO,
} from '../../discounts/dto/discounts.dto.js';
import { DiscountsService } from '../../discounts/services/discounts.service.js';
import { MeterAggregationService } from '../../meters/services/meter-aggregation.service.js';
import { MeterAnalyticsService } from '../../meters/services/meter-analytics.service.js';
import { toFeatureDefinitionDTO } from '../../plans/dto/feature-definitions.dto.js';
import { toOrgPlanAssignmentDTO, toPlanDTO } from '../../plans/dto/plans.dto.js';
import { FeatureValueTypeENUM } from '../../plans/entities/feature-definition.entity.js';
import { FeatureDefinitionsService } from '../../plans/services/feature-definitions.service.js';
import { PlansService } from '../../plans/services/plans.service.js';
import { AiToolAuditInterceptor } from '../interceptors/ai-tool-audit.interceptor.js';
import { McpScopes, type McpRequestLike } from '../mcp/mcp-auth.types.js';
import { McpScopeGuard } from '../mcp/mcp-scope.guard.js';

function pinnedOrgId(ctx: McpContext): string {
  const req = ctx.request as McpRequestLike | undefined;
  const orgId = req?.mcpPrincipal?.orgId ?? req?.orgId;
  if (!orgId) {
    throw new UnauthorizedException('Org-scoped MCP caller requires orgId');
  }
  return orgId;
}

const FeatureValueSchema = z.union([z.boolean(), z.number(), z.string(), z.array(z.string())]);
const EntitlementValueSchema = z.union([z.boolean(), z.number(), z.string()]);

const IdSchema = z.object({ id: z.string().uuid() });
const OrgIdSchema = z.object({ orgId: z.string().uuid() });

const CreateFeatureSchema = z.object({
  key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
  name: z.string().min(1).max(160),
  description: z.string().max(2000).nullable().optional(),
  valueType: z.nativeEnum(FeatureValueTypeENUM),
  options: z.array(z.string()).max(100).optional(),
  defaultValue: FeatureValueSchema.nullable().optional(),
  isActive: z.boolean().optional(),
});

const UpdateFeatureSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(160).optional(),
  description: z.string().max(2000).nullable().optional(),
  valueType: z.nativeEnum(FeatureValueTypeENUM).optional(),
  options: z.array(z.string()).max(100).optional(),
  defaultValue: FeatureValueSchema.nullable().optional(),
  isActive: z.boolean().optional(),
});

const PlanCreditPolicyDefaultsSchema = z.object({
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

const PlanFeeDefaultSchema = z.object({
  kind: z.nativeEnum(ChargeKindENUM),
  cadence: z.nativeEnum(ChargeCadenceENUM),
  sku: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  amountCents: z.string().regex(/^\d+$/),
  currency: z.string().max(8).optional(),
  featureKey: z.string().max(64).nullable().optional(),
});

const PlanMeterCapDefaultSchema = z.object({
  meterSlug: z.string().min(1).max(64),
  window: z.nativeEnum(MeterCapWindowENUM),
  dimensionKey: z.string().max(128).nullable().optional(),
  dimensionValue: z.string().max(200).nullable().optional(),
  softCap: z.string().nullable().optional(),
  hardCap: z.string().nullable().optional(),
  thresholdPercents: z.array(z.number().int().min(1).max(100)).max(10).optional(),
  enforceHardCap: z.boolean().optional(),
});

const CreatePlanSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(160),
  description: z.string().max(2000).nullable().optional(),
  isActive: z.boolean().optional(),
  creditPolicyDefaults: PlanCreditPolicyDefaultsSchema.nullable().optional(),
  feeDefaults: z.array(PlanFeeDefaultSchema).max(50).optional(),
  meterCapDefaults: z.array(PlanMeterCapDefaultSchema).max(50).optional(),
  entitlements: z.record(z.string(), EntitlementValueSchema).optional(),
});

const UpdatePlanSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(160).optional(),
  description: z.string().max(2000).nullable().optional(),
  isActive: z.boolean().optional(),
  creditPolicyDefaults: PlanCreditPolicyDefaultsSchema.nullable().optional(),
  feeDefaults: z.array(PlanFeeDefaultSchema).max(50).optional(),
  meterCapDefaults: z.array(PlanMeterCapDefaultSchema).max(50).optional(),
  entitlements: z.record(z.string(), EntitlementValueSchema).optional(),
});

const OrgMeterUsageSummarySchema = z.object({
  from: z.string().describe('ISO-8601 period start (inclusive)'),
  to: z.string().describe('ISO-8601 period end (exclusive)'),
});

const OrgMeterUsageBreakdownSchema = z.object({
  meterSlug: z.string().min(1),
  from: z.string(),
  to: z.string(),
  granularity: z.enum(['day', 'hour']).optional(),
  groupBy: z.string().optional(),
});

const OrgListDiscountsSchema = z.object({
  status: z.nativeEnum(OrgDiscountStatusENUM).optional(),
});

const ListDiscountsSchema = z.object({
  isActive: z.boolean().optional(),
});

const DiscountRuleExtraFields = {
  currency: z.string().max(8).optional(),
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
};

const CreateDiscountSchema = z.object({
  code: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_:-]{1,63}$/),
  name: z.string().min(1).max(160),
  description: z.string().nullable().optional(),
  discountType: z.nativeEnum(DiscountTypeENUM),
  percentBps: z.number().int().min(1).max(10000).nullable().optional(),
  amountCents: z.string().regex(/^\d+$/).nullable().optional(),
  bonusQuantityMicro: z.string().regex(/^\d+$/).nullable().optional(),
  overrideUnitPriceMicroCents: z.string().regex(/^\d+$/).nullable().optional(),
  scopeType: z.nativeEnum(DiscountScopeTypeENUM),
  scopeTargets: z.record(z.string(), z.unknown()).optional(),
  eligiblePlanSlugs: z.array(z.string()).nullable().optional(),
  isActive: z.boolean().optional(),
  ...DiscountRuleExtraFields,
});

const UpdateDiscountSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(160).optional(),
  description: z.string().nullable().optional(),
  percentBps: z.number().int().min(1).max(10000).nullable().optional(),
  amountCents: z.string().regex(/^\d+$/).nullable().optional(),
  bonusQuantityMicro: z.string().regex(/^\d+$/).nullable().optional(),
  overrideUnitPriceMicroCents: z.string().regex(/^\d+$/).nullable().optional(),
  scopeTargets: z.record(z.string(), z.unknown()).optional(),
  eligiblePlanSlugs: z.array(z.string()).nullable().optional(),
  isActive: z.boolean().optional(),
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
});

const ListOrgDiscountsSchema = z.object({
  orgId: z.string().uuid(),
  status: z.nativeEnum(OrgDiscountStatusENUM).optional(),
});

const AssignOrgDiscountInputSchema = z.object({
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
  scopeType: z.nativeEnum(DiscountScopeTypeENUM).optional(),
  scopeTargets: z.record(z.string(), z.unknown()).optional(),
  keepOnPlanChange: z.boolean().optional(),
  effectiveFrom: z.string().optional(),
  effectiveTo: z.string().nullable().optional(),
  reason: z.string().max(500).nullable().optional(),
  externalRef: z.string().max(128).nullable().optional(),
  ...DiscountRuleExtraFields,
});

const AssignOrgDiscountSchema = AssignOrgDiscountInputSchema.extend({
  orgId: z.string().uuid(),
});

const UpdateOrgDiscountSchema = z.object({
  orgId: z.string().uuid(),
  discountId: z.string().uuid(),
  name: z.string().min(1).max(160).optional(),
  description: z.string().nullable().optional(),
  status: z.enum([OrgDiscountStatusENUM.ACTIVE, OrgDiscountStatusENUM.PAUSED]).optional(),
  effectiveTo: z.string().nullable().optional(),
  durationPeriods: z.number().int().min(1).max(1200).nullable().optional(),
  maxDiscountCentsPerPeriod: z.string().regex(/^\d+$/).nullable().optional(),
  maxTotalDiscountCents: z.string().regex(/^\d+$/).nullable().optional(),
  keepOnPlanChange: z.boolean().optional(),
  reason: z.string().max(500).nullable().optional(),
  externalRef: z.string().max(128).nullable().optional(),
});

const RevokeOrgDiscountSchema = z.object({
  orgId: z.string().uuid(),
  discountId: z.string().uuid(),
  reason: z.string().max(500).optional(),
});

const PreviewOrgDiscountsSchema = z.object({
  orgId: z.string().uuid(),
  from: z.string(),
  to: z.string(),
  candidateDiscounts: z.array(AssignOrgDiscountInputSchema).optional(),
});

const AssignOrgPlanSchema = z.object({
  orgId: z.string().uuid(),
  planId: z.string().uuid().optional(),
  planSlug: z.string().max(64).optional(),
  effectiveFrom: z.string().optional(),
  applyDefaults: z.boolean().optional(),
  entitlementOverrides: z.record(z.string(), EntitlementValueSchema).optional(),
  discounts: z.array(AssignOrgDiscountInputSchema).max(50).optional(),
  preserveExistingDiscounts: z.boolean().optional(),
  dryRun: z.boolean().optional(),
});

@Injectable()
@UseGuards(McpScopeGuard)
@UseInterceptors(AiToolAuditInterceptor)
export class McpPlansFeaturesTools {
  constructor(
    private readonly features: FeatureDefinitionsService,
    private readonly plans: PlansService,
    private readonly meterAgg: MeterAggregationService,
    private readonly meterAnalytics: MeterAnalyticsService,
    @Optional() private readonly discounts?: DiscountsService,
  ) {}

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_features',
    description: 'List configured feature definitions.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listFeatures() {
    const items = await this.features.listFeatures();
    return { items: items.map(toFeatureDefinitionDTO), nextCursor: null };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_feature',
    description: 'Get a single feature definition by ID.',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getFeature(input: z.infer<typeof IdSchema>) {
    return toFeatureDefinitionDTO(await this.features.getFeatureById(input.id));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_create_feature',
    description: 'Create a reusable feature definition.',
    inputSchema: CreateFeatureSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createFeature(input: z.infer<typeof CreateFeatureSchema>) {
    return toFeatureDefinitionDTO(await this.features.createFeature(input));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_update_feature',
    description: 'Update an existing feature definition.',
    inputSchema: UpdateFeatureSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updateFeature(input: z.infer<typeof UpdateFeatureSchema>) {
    const { id, ...dto } = input;
    return toFeatureDefinitionDTO(await this.features.updateFeature(id, dto));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_delete_feature',
    description: 'Delete a feature definition (fails if referenced by plans or overrides).',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async deleteFeature(input: z.infer<typeof IdSchema>) {
    await this.features.deleteFeature(input.id);
    return { deleted: true, id: input.id };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_plans',
    description: 'List reusable billing plans and entitlement templates.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listPlans() {
    const items = await this.plans.listPlans();
    return { items: items.map(toPlanDTO), nextCursor: null };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_plan',
    description: 'Get a single plan by ID.',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getPlan(input: z.infer<typeof IdSchema>) {
    return toPlanDTO(await this.plans.getPlanById(input.id));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_create_plan',
    description: 'Create a reusable plan bundling credit defaults, fees, meter caps, and entitlements.',
    inputSchema: CreatePlanSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createPlan(input: z.infer<typeof CreatePlanSchema>) {
    return toPlanDTO(await this.plans.createPlan(input));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_update_plan',
    description: 'Update an existing plan.',
    inputSchema: UpdatePlanSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updatePlan(input: z.infer<typeof UpdatePlanSchema>) {
    const { id, ...dto } = input;
    return toPlanDTO(await this.plans.updatePlan(id, dto));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_delete_plan',
    description: 'Delete a plan (fails if active org assignments exist).',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async deletePlan(input: z.infer<typeof IdSchema>) {
    await this.plans.deletePlan(input.id);
    return { deleted: true, id: input.id };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_org_plan',
    description: 'Get the active plan assignment for an organization (or null).',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getOrgPlan(input: z.infer<typeof OrgIdSchema>) {
    const assignment = await this.plans.getOrgPlan(input.orgId);
    return assignment ? toOrgPlanAssignmentDTO(assignment) : null;
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_assign_org_plan',
    description: 'Assign or switch an organization plan with optional entitlementOverrides and applyDefaults. Supports dryRun.',
    inputSchema: AssignOrgPlanSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async assignOrgPlan(input: z.infer<typeof AssignOrgPlanSchema>, ctx?: McpContext) {
    const { orgId, dryRun, ...dto } = input;
    if (dryRun) {
      const current = await this.plans.getOrgPlan(orgId);
      return {
        dryRun: true,
        orgId,
        currentPlan: current ? toOrgPlanAssignmentDTO(current) : null,
        proposedAssignment: dto,
      };
    }
    if (dto.applyDefaults !== false) {
      const req = ctx?.request as McpRequestLike | undefined;
      const principal = req?.mcpPrincipal;
      if (principal && !principal.scopes.has('token:billing:admin')) {
        throw new ForbiddenException(
          'Applying plan billing/metering defaults requires token:billing:admin scope (or pass applyDefaults: false)',
        );
      }
    }
    return toOrgPlanAssignmentDTO(await this.plans.assignPlanToOrg(orgId, dto));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_unassign_org_plan',
    description: 'Unassign the active plan from an organization.',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async unassignOrgPlan(input: z.infer<typeof OrgIdSchema>) {
    await this.plans.unassignPlanFromOrg(input.orgId);
    return { unassigned: true, orgId: input.orgId };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_org_entitlements',
    description: 'Resolve merged plan entitlements, overrides, meter cap utilization, and credit verdict for an org.',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getOrgEntitlements(input: z.infer<typeof OrgIdSchema>) {
    return this.plans.resolveOrgEntitlements(input.orgId);
  }

  // Org-scoped self-service read tools (hard-pinned to principal.orgId)
  @McpScopes('token:org:read')
  @Tool({
    name: 'org_get_entitlements',
    description: 'Get the authenticated organization unified entitlements snapshot (plan, features, meter caps, credits).',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async orgGetEntitlements(_input: Record<string, never>, ctx: McpContext) {
    return this.plans.resolveOrgEntitlements(pinnedOrgId(ctx));
  }

  @McpScopes('token:org:read')
  @Tool({
    name: 'org_get_meter_usage_summary',
    description: 'Get rated period usage summary (LLM + meters + fees) for the authenticated organization.',
    inputSchema: OrgMeterUsageSummarySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async orgGetMeterUsageSummary(input: z.infer<typeof OrgMeterUsageSummarySchema>, ctx: McpContext) {
    const orgId = pinnedOrgId(ctx);
    const fromDate = new Date(input.from);
    const toDate = new Date(input.to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate >= toDate) {
      throw new BadRequestException('from and to must be valid ISO-8601 dates with from < to');
    }
    return this.meterAgg.buildOrgPeriodSummary(orgId, fromDate, toDate);
  }

  @McpScopes('token:org:read')
  @Tool({
    name: 'org_get_meter_usage_breakdown',
    description: 'Get time-bucketed meter usage breakdown for the authenticated organization.',
    inputSchema: OrgMeterUsageBreakdownSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async orgGetMeterUsageBreakdown(input: z.infer<typeof OrgMeterUsageBreakdownSchema>, ctx: McpContext) {
    const orgId = pinnedOrgId(ctx);
    return this.meterAnalytics.getMeterBreakdown(orgId, input);
  }

  @McpScopes('token:org:read')
  @Tool({
    name: 'org_list_discounts',
    description: 'List active or historical discounts assigned to the authenticated organization.',
    inputSchema: OrgListDiscountsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async orgListDiscounts(input: z.infer<typeof OrgListDiscountsSchema>, ctx: McpContext) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    const orgId = pinnedOrgId(ctx);
    const [rows, lifetime] = await Promise.all([
      this.discounts.listOrgDiscounts(orgId, { status: input.status }),
      this.discounts.getLifetimeAppliedByDiscountId(orgId),
    ]);
    return {
      items: rows.map((r) => toOrgDiscountDTO(r, lifetime.get(r.id) ?? 0n)),
      nextCursor: null,
    };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_discounts',
    description: 'List reusable discount catalog templates.',
    inputSchema: ListDiscountsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listDiscounts(input: z.infer<typeof ListDiscountsSchema>) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    const items = await this.discounts.listTemplates({ isActive: input.isActive });
    return { items: items.map(toDiscountTemplateDTO), nextCursor: null };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_discount',
    description: 'Get a single reusable discount catalog template by ID.',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getDiscount(input: z.infer<typeof IdSchema>) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    return toDiscountTemplateDTO(await this.discounts.getTemplateById(input.id));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_create_discount',
    description: 'Create a reusable discount template.',
    inputSchema: CreateDiscountSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createDiscount(input: z.infer<typeof CreateDiscountSchema>) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    const created = await this.discounts.createTemplate({
      code: input.code,
      name: input.name,
      description: input.description ?? null,
      discountType: input.discountType,
      percentBps: input.percentBps ?? null,
      amountCents: input.amountCents ?? null,
      bonusQuantityMicro: input.bonusQuantityMicro ?? null,
      overrideUnitPriceMicroCents: input.overrideUnitPriceMicroCents ?? null,
      currency: input.currency,
      scopeType: input.scopeType,
      scopeTargets: input.scopeTargets,
      maxDiscountCentsPerPeriod: input.maxDiscountCentsPerPeriod ?? null,
      maxTotalDiscountCents: input.maxTotalDiscountCents ?? null,
      minSubtotalCents: input.minSubtotalCents ?? null,
      stackingMode: input.stackingMode,
      compoundMode: input.compoundMode,
      applyOrder: input.applyOrder,
      appliesToCustomRates: input.appliesToCustomRates,
      creditImpact: input.creditImpact,
      durationType: input.durationType,
      durationPeriods: input.durationPeriods ?? null,
      eligiblePlanSlugs: input.eligiblePlanSlugs ?? null,
      isActive: input.isActive,
    });
    return toDiscountTemplateDTO(created);
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_update_discount',
    description: 'Update an existing reusable discount template.',
    inputSchema: UpdateDiscountSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updateDiscount(input: z.infer<typeof UpdateDiscountSchema>) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    const { id, ...dto } = input;
    return toDiscountTemplateDTO(await this.discounts.updateTemplate(id, dto));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_delete_discount',
    description: 'Delete a reusable discount template (fails if active org discounts reference it).',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async deleteDiscount(input: z.infer<typeof IdSchema>) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    await this.discounts.deleteTemplate(input.id);
    return { deleted: true, id: input.id };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_org_discounts',
    description: 'List discounts assigned to an organization.',
    inputSchema: ListOrgDiscountsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listOrgDiscounts(input: z.infer<typeof ListOrgDiscountsSchema>) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    const [rows, lifetime] = await Promise.all([
      this.discounts.listOrgDiscounts(input.orgId, { status: input.status }),
      this.discounts.getLifetimeAppliedByDiscountId(input.orgId),
    ]);
    return {
      items: rows.map((r) => toOrgDiscountDTO(r, lifetime.get(r.id) ?? 0n)),
      nextCursor: null,
    };
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_assign_org_discount',
    description: 'Assign a discount template or bespoke discount to an organization.',
    inputSchema: AssignOrgDiscountSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async assignOrgDiscount(input: z.infer<typeof AssignOrgDiscountSchema>) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    const { orgId, ...rest } = input;
    return toOrgDiscountDTO(await this.discounts.assignOrgDiscount(orgId, rest), 0n);
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_update_org_discount',
    description: 'Update an assigned organization discount (status pause/resume, expiry, caps, metadata).',
    inputSchema: UpdateOrgDiscountSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updateOrgDiscount(input: z.infer<typeof UpdateOrgDiscountSchema>) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    const { orgId, discountId, ...dto } = input;
    return toOrgDiscountDTO(await this.discounts.updateOrgDiscount(orgId, discountId, dto));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_revoke_org_discount',
    description: 'Revoke an organization discount.',
    inputSchema: RevokeOrgDiscountSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async revokeOrgDiscount(input: z.infer<typeof RevokeOrgDiscountSchema>) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    return toOrgDiscountDTO(
      await this.discounts.revokeOrgDiscount(input.orgId, input.discountId, { reason: input.reason }),
    );
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_org_discount_applications',
    description: 'List historical discount application ledger entries for an organization.',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listOrgDiscountApplications(input: z.infer<typeof OrgIdSchema>) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    const rows = await this.discounts.listApplications(input.orgId);
    return { items: rows.map(toOrgDiscountApplicationDTO), nextCursor: null };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_preview_org_discounts',
    description: 'Preview gross-to-net rated summary for an organization with candidate discounts.',
    inputSchema: PreviewOrgDiscountsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async previewOrgDiscounts(input: z.infer<typeof PreviewOrgDiscountsSchema>) {
    if (!this.discounts) throw new BadRequestException('Discounts module is not enabled');
    const from = new Date(input.from);
    const to = new Date(input.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
      throw new BadRequestException('from and to must be valid ISO-8601 dates with from < to');
    }
    const candidates = input.candidateDiscounts
      ? await Promise.all(
          input.candidateDiscounts.map((c, idx) => this.discounts!.resolveCandidateInputToRule(c, idx)),
        )
      : undefined;
    return this.meterAgg.buildOrgPeriodSummary(input.orgId, from, to, {
      overrideDiscounts: candidates,
    });
  }
}
