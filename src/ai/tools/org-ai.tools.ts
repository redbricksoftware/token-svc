import { Injectable, UnauthorizedException, UseGuards, UseInterceptors } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { AgentFunction, type AgentFunctionContext } from '@nestjs/ai';
import { Tool, type McpContext } from '@nestjs/mcp';
import { CreditRateCardStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import { Repository } from 'typeorm';
import { z } from 'zod';
import type { RequestWithApiAuth } from '../../auth/guards/auth-context.helper.js';
import { OrgApiKeyGuard } from '../../auth/guards/org-api-key.guard.js';
import { CatalogService } from '../../catalog/services/catalog.service.js';
import { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import { CreditEstimateService } from '../../credit/services/credit-estimate.service.js';
import { CreditLedgerService } from '../../credit/services/credit-ledger.service.js';
import { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import { CreditPolicyService } from '../../credit-policy/services/credit-policy.service.js';
import { UsageAggregationService } from '../../usage/services/usage-aggregation.service.js';
import { formatCents, formatMicroCents, formatMicroCredits, formatWholeCredits } from '../formatters/ai-money.formatter.js';
import { AiToolAuditInterceptor } from '../interceptors/ai-tool-audit.interceptor.js';

type DualToolContext = Pick<AgentFunctionContext<RequestWithApiAuth, { scope?: string; orgId?: string }>, 'request'> & {
  user?: { scope?: string; orgId?: string };
};

function pinnedOrgId(ctx: DualToolContext): string {
  const orgId = ctx?.user?.orgId ?? ctx?.request?.orgId;
  if (!orgId) {
    throw new UnauthorizedException('Org-scoped caller with orgId required');
  }
  return orgId;
}

const DateRangeSchema = z.object({
  from: z.string().describe('ISO-8601 start date/timestamp (inclusive), e.g. 2026-12-01'),
  to: z.string().describe('ISO-8601 end date/timestamp (exclusive), e.g. 2026-12-26'),
});

const BreakdownSchema = DateRangeSchema.extend({
  by: z.enum(['VENDOR', 'MODEL']).describe('Dimension to group usage breakdown by'),
});

const EstimateSchema = z.object({
  llm: z.string().describe('Provider/LLM slug, e.g. anthropic or openai'),
  model: z.string().describe('Model slug, e.g. claude-sonnet-4'),
  inputTokens: z.string().regex(/^\d+$/).default('0').describe('Estimated input token count as integer string'),
  outputTokens: z.string().regex(/^\d+$/).default('0').describe('Estimated output token count as integer string'),
  cacheReadTokens: z.string().regex(/^\d+$/).default('0').describe('Estimated cache-read token count as integer string'),
  cacheWriteTokens: z.string().regex(/^\d+$/).default('0').describe('Estimated cache-write token count as integer string'),
});

/**
 * Core org-scoped read-only tools dual-exposed to `@nestjs/ai` (`@AgentFunction`)
 * and `@nestjs/mcp` (`@Tool`). Every tool is hard-pinned to `caller.user.orgId`
 * (never accepts an `orgId` argument from the model or MCP client).
 *
 * Portable across both `token-svc-standalone` and `token-svc`.
 */
@Injectable()
@UseGuards(OrgApiKeyGuard)
@UseInterceptors(AiToolAuditInterceptor)
export class OrgAiTools {
  constructor(
    private readonly ledger: CreditLedgerService,
    private readonly creditPolicy: CreditPolicyService,
    @InjectRepository(CreditReservation)
    private readonly reservationsRepo: Repository<CreditReservation>,
    private readonly usageAgg: UsageAggregationService,
    private readonly rateCards: CreditRateCardService,
    private readonly catalog: CatalogService,
    private readonly estimator: CreditEstimateService,
  ) {}

  @AgentFunction({
    name: 'org_get_credit_balance',
    description: 'Get the authenticated organization credit balance, active period window, allotment, spend, held reservations, and metering policy.',
    scopes: ['org'],
  })
  @Tool({
    name: 'org_get_credit_balance',
    description: 'Get the authenticated organization credit balance, active period window, allotment, spend, held reservations, and metering policy.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getCreditBalance(_input: Record<string, never>, ctx: AgentFunctionContext | McpContext) {
    const orgId = pinnedOrgId(ctx as DualToolContext);
    const [bal, policy] = await Promise.all([
      this.ledger.periodBalance(orgId),
      this.creditPolicy.getForOrg(orgId),
    ]);
    return {
      orgId,
      periodStart: bal.periodStart.toISOString(),
      periodEnd: bal.periodEnd.toISOString(),
      metering: bal.metering,
      allotment: formatWholeCredits(bal.allotmentCredits),
      granted: formatWholeCredits(bal.grantedCredits),
      spent: formatMicroCredits(bal.spentMicro),
      held: formatMicroCredits(bal.heldMicro),
      billingMode: policy.billingMode,
      billingPeriod: policy.billingPeriod,
      overageCapCredits: policy.overageCapCredits?.toString() ?? null,
    };
  }

  @AgentFunction({
    name: 'org_list_active_reservations',
    description: 'List currently held (active) credit reservations for the authenticated organization.',
    scopes: ['org'],
  })
  @Tool({
    name: 'org_list_active_reservations',
    description: 'List currently held (active) credit reservations for the authenticated organization.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listActiveReservations(_input: Record<string, never>, ctx: AgentFunctionContext | McpContext) {
    const orgId = pinnedOrgId(ctx as DualToolContext);
    const rows = await this.reservationsRepo.find({
      where: { orgId, status: 'held' },
      order: { createdAt: 'DESC' },
      take: 50,
    });
    return {
      orgId,
      count: rows.length,
      reservations: rows.map((r) => ({
        id: r.id,
        amount: formatMicroCredits(r.amountCreditsMicro),
        status: r.status,
        periodStart: r.periodStart.toISOString(),
        expiresAt: r.expiresAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  @AgentFunction({
    name: 'org_get_usage_rollups',
    description: 'Get daily token usage and cost rollups for the authenticated organization over a date range.',
    inputSchema: DateRangeSchema,
    scopes: ['org'],
  })
  @Tool({
    name: 'org_get_usage_rollups',
    description: 'Get daily token usage and cost rollups for the authenticated organization over a date range.',
    inputSchema: DateRangeSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getUsageRollups(input: z.infer<typeof DateRangeSchema>, ctx: AgentFunctionContext | McpContext) {
    const orgId = pinnedOrgId(ctx as DualToolContext);
    const res = await this.usageAgg.getDailyRollups(orgId, input.from, input.to);
    const totalCents = res.items.reduce((acc, item) => acc + BigInt(item.totalCostCents), 0n);
    return {
      orgId,
      from: res.from,
      to: res.to,
      granularity: res.granularity,
      totalCost: formatCents(totalCents),
      items: res.items.map((item) => ({
        ...item,
        cost: formatCents(item.totalCostCents),
        credits: formatMicroCredits(item.totalCreditsMicro),
      })),
    };
  }

  @AgentFunction({
    name: 'org_get_usage_breakdown',
    description: 'Get token usage and cost breakdown by VENDOR or MODEL for the authenticated organization.',
    inputSchema: BreakdownSchema,
    scopes: ['org'],
  })
  @Tool({
    name: 'org_get_usage_breakdown',
    description: 'Get token usage and cost breakdown by VENDOR or MODEL for the authenticated organization.',
    inputSchema: BreakdownSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getUsageBreakdown(input: z.infer<typeof BreakdownSchema>, ctx: AgentFunctionContext | McpContext) {
    const orgId = pinnedOrgId(ctx as DualToolContext);
    const res = await this.usageAgg.getBreakdownByDimension(orgId, input.from, input.to, input.by);
    const totalCents = res.items.reduce((acc, item) => acc + BigInt(item.totalCostCents), 0n);
    return {
      orgId,
      from: res.from,
      to: res.to,
      by: res.by,
      totalCost: formatCents(totalCents),
      items: res.items.map((item) => ({
        ...item,
        cost: formatCents(item.totalCostCents),
        credits: formatMicroCredits(item.totalCreditsMicro),
      })),
    };
  }

  @AgentFunction({
    name: 'org_list_active_rate_cards',
    description: 'List currently published credit rate cards and active catalog models with pre-formatted pricing.',
    scopes: ['org'],
  })
  @Tool({
    name: 'org_list_active_rate_cards',
    description: 'List currently published credit rate cards and active catalog models with pre-formatted pricing.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listActiveRateCards(_input: Record<string, never>, ctx: AgentFunctionContext | McpContext) {
    // Ensure org caller context is present (enforces guard invariant consistently).
    pinnedOrgId(ctx as DualToolContext);
    const [cards, models] = await Promise.all([
      this.rateCards.list({ status: CreditRateCardStatusENUM.PUBLISHED }),
      this.catalog.listModels(),
    ]);
    return {
      publishedCreditRateCards: cards.map((c) => ({
        id: c.id,
        slug: c.slug,
        version: c.version,
        llmSlug: c.llmSlug,
        modelSlug: c.modelSlug,
        publishedAt: c.publishedAt?.toISOString() ?? null,
      })),
      catalogModels: models.items.map((m) => ({
        id: m.id,
        slug: m.slug,
        displayName: m.displayName,
        isActive: m.isActive,
        currentPrice: m.currentPrice
          ? {
              inputPerToken: formatMicroCents(m.currentPrice.inputMicroCentsPerToken),
              outputPerToken: formatMicroCents(m.currentPrice.outputMicroCentsPerToken),
              cacheReadPerToken: formatMicroCents(m.currentPrice.cacheReadMicroCentsPerToken),
              cacheWritePerToken: formatMicroCents(m.currentPrice.cacheWriteMicroCentsPerToken),
            }
          : null,
      })),
    };
  }

  @AgentFunction({
    name: 'org_estimate_cost',
    description: 'Estimate credits required for a hypothetical LLM call given provider slug, model slug, and token counts.',
    inputSchema: EstimateSchema,
    scopes: ['org'],
  })
  @Tool({
    name: 'org_estimate_cost',
    description: 'Estimate credits required for a hypothetical LLM call given provider slug, model slug, and token counts.',
    inputSchema: EstimateSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async estimateCost(input: z.infer<typeof EstimateSchema>, ctx: AgentFunctionContext | McpContext) {
    pinnedOrgId(ctx as DualToolContext);
    const res = await this.estimator.estimate({
      llm: input.llm,
      model: input.model,
      estimate: {
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cacheReadTokens: input.cacheReadTokens,
        cacheWriteTokens: input.cacheWriteTokens,
      },
    });
    return {
      llm: input.llm,
      model: input.model,
      modelKnown: res.modelKnown,
      estimatedCredits: res.estimatedCreditsMicro !== null ? formatMicroCredits(res.estimatedCreditsMicro) : null,
    };
  }
}
