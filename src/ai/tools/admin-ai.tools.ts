import { Injectable, UnauthorizedException, UseGuards, UseInterceptors } from '@nestjs/common';
import { AgentFunction, type AgentFunctionContext } from '@nestjs/ai';
import { Tool, type McpContext } from '@nestjs/mcp';
import { CreditGrantSourceENUM, CreditRateCardStatusENUM, WebhookDeliveryStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import { z } from 'zod';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import type { RequestWithApiAuth } from '../../auth/guards/auth-context.helper.js';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { CreditLedgerService } from '../../credit/services/credit-ledger.service.js';
import { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import { CreditReconService } from '../../credit/services/credit-recon.service.js';
import { OrganizationsService } from '../../organizations/services/organizations.service.js';
import { WebhookDeliveriesService } from '../../alerts/services/webhook-deliveries.service.js';
import { IntegrityCheckService } from '../../recon/services/integrity-check.service.js';
import { CrossOrgCostSummaryService } from '../../usage/services/cross-org-cost-summary.service.js';
import { formatCents, formatMicroCents, formatMicroCredits, formatWholeCredits } from '../formatters/ai-money.formatter.js';
import { AiToolAuditInterceptor } from '../interceptors/ai-tool-audit.interceptor.js';
import { AiProposalService } from '../services/ai-proposal.service.js';

type DualToolContext = Pick<AgentFunctionContext<RequestWithApiAuth, { scope?: string; apiKeyId?: string }>, 'request'> & {
  user?: { scope?: string; apiKeyId?: string };
};

function callerApiKeyId(ctx: DualToolContext): string {
  const id = ctx?.user?.apiKeyId ?? ctx?.request?.apiKeyId ?? ctx?.request?.apiKey?.id;
  if (!id) {
    throw new UnauthorizedException('Admin API key identity required');
  }
  return id;
}

const CrossOrgSummarySchema = z.object({
  asOf: z.string().optional().describe('ISO-8601 timestamp to evaluate cost summary as of (defaults to now)'),
  limit: z.number().int().min(1).max(100).optional().describe('Max org rows to return'),
});

const OrgDeepDiveSchema = z.object({
  orgId: z.string().describe('Target organization ID'),
  from: z.string().optional().describe('Optional ISO-8601 reconciliation start date (default 30 days ago)'),
  to: z.string().optional().describe('Optional ISO-8601 reconciliation end date (default now)'),
});

const MarginReadoutSchema = z.object({
  rateCardId: z.string().describe('Credit rate card ID'),
});

const FailedWebhooksSchema = z.object({
  orgId: z.string().describe('Target organization ID'),
  limit: z.number().int().min(1).max(100).optional().describe('Max deliveries to inspect (default 50)'),
});

const ProposeCreditGrantSchema = z.object({
  orgId: z.string().describe('Target organization ID'),
  source: z.nativeEnum(CreditGrantSourceENUM).describe('Grant source (PLAN_ALLOTMENT, TOP_UP, PROMO, ADJUSTMENT, ROLLOVER)'),
  amountCredits: z.string().regex(/^-?\d+$/).describe('Whole credit delta as integer string (negative only for ADJUSTMENT clawbacks)'),
  expiresAt: z.string().optional().describe('Optional ISO-8601 expiry timestamp'),
  periodKey: z.string().optional().describe('Optional billing period key (e.g. 2026-12)'),
  reason: z.string().max(240).describe('Human-readable justification for this grant'),
});

const ProposeRateCardPublishSchema = z.object({
  rateCardId: z.string().describe('Credit rate card ID to publish'),
  expectedRevision: z.number().int().min(0).describe('Current revision number for optimistic concurrency check'),
});

const ProposeRateCardRetireSchema = z.object({
  rateCardId: z.string().describe('Published credit rate card ID to retire'),
});

/**
 * Core admin-scoped `@AgentFunction()` + `@Tool()` surface. Mutating financial
 * operations NEVER execute directly — they return a dry-run proposal requiring
 * explicit human confirmation at `POST /v1/admin/ai/proposals/:id/confirm`.
 *
 * Portable across both `token-svc-standalone` and `token-svc`.
 */
@Injectable()
@UseGuards(AdminApiKeyGuard)
@UseInterceptors(AiToolAuditInterceptor)
export class AdminAiTools {
  constructor(
    private readonly crossOrgCost: CrossOrgCostSummaryService,
    private readonly orgs: OrganizationsService,
    private readonly ledger: CreditLedgerService,
    private readonly grants: CreditGrantService,
    private readonly creditRecon: CreditReconService,
    private readonly rateCards: CreditRateCardService,
    private readonly webhooks: WebhookDeliveriesService,
    private readonly integrity: IntegrityCheckService,
    private readonly proposals: AiProposalService,
  ) {}

  @AgentFunction({
    name: 'admin_cross_org_cost_summary',
    description: 'Summarize usage costs across all organizations with pre-formatted USD strings.',
    inputSchema: CrossOrgSummarySchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_cross_org_cost_summary',
    description: 'Summarize usage costs across all organizations with pre-formatted USD strings.',
    inputSchema: CrossOrgSummarySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async crossOrgCostSummary(input: z.infer<typeof CrossOrgSummarySchema>) {
    const asOf = input.asOf ? new Date(input.asOf) : new Date();
    const res = await this.crossOrgCost.build(asOf, input.limit ?? 50);
    return res;
  }

  @AgentFunction({
    name: 'admin_org_deep_dive',
    description: 'Inspect one organization in depth: metadata, live credit balance, recent grants, and credit reconciliation drift.',
    inputSchema: OrgDeepDiveSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_org_deep_dive',
    description: 'Inspect one organization in depth: metadata, live credit balance, recent grants, and credit reconciliation drift.',
    inputSchema: OrgDeepDiveSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async orgDeepDive(input: z.infer<typeof OrgDeepDiveSchema>) {
    const to = input.to ?? new Date().toISOString();
    const from = input.from ?? new Date(Date.now() - 30 * 86_400_000).toISOString();
    const [org, bal, grantsPage, recon] = await Promise.all([
      this.orgs.get(input.orgId),
      this.ledger.periodBalance(input.orgId),
      this.grants.listForOrg(input.orgId, { limit: 20 }),
      this.creditRecon.reconcile({ orgId: input.orgId, from, to, groupBy: 'model' }),
    ]);

    return {
      organization: { id: org.id, name: org.name, createdAt: org.createdAt.toISOString() },
      balance: {
        periodStart: bal.periodStart.toISOString(),
        periodEnd: bal.periodEnd.toISOString(),
        metering: bal.metering,
        allotment: formatWholeCredits(bal.allotmentCredits),
        granted: formatWholeCredits(bal.grantedCredits),
        spent: formatMicroCredits(bal.spentMicro),
        held: formatMicroCredits(bal.heldMicro),
      },
      recentGrants: grantsPage.items.map((g) => ({
        id: g.id,
        source: g.source,
        amount: formatWholeCredits(g.amountCredits),
        periodKey: g.periodKey,
        expiresAt: g.expiresAt?.toISOString() ?? null,
        createdAt: g.createdAt.toISOString(),
      })),
      reconciliation: {
        from: recon.from,
        to: recon.to,
        creditValue: recon.creditValueMicroCents ? formatMicroCents(recon.creditValueMicroCents) : null,
        rows: recon.items.map((r) => ({
          key: r.key,
          eventCount: r.eventCount,
          credits: formatMicroCredits(r.totalCreditsMicro),
          revenue: formatMicroCents(r.revenueMicroCents),
          cost: formatMicroCents(r.costMicroCents),
          realizedMarginBps: r.realizedMarginBps,
        })),
      },
    };
  }

  @AgentFunction({
    name: 'admin_credit_rate_card_margin',
    description: 'Read margin floor admissibility and blended margin readout for a credit rate card.',
    inputSchema: MarginReadoutSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_credit_rate_card_margin',
    description: 'Read margin floor admissibility and blended margin readout for a credit rate card.',
    inputSchema: MarginReadoutSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async creditRateCardMargin(input: z.infer<typeof MarginReadoutSchema>) {
    return this.rateCards.marginReadout(input.rateCardId);
  }

  @AgentFunction({
    name: 'admin_failed_webhook_deliveries',
    description: 'Diagnose failed alert/webhook deliveries for an organization.',
    inputSchema: FailedWebhooksSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_failed_webhook_deliveries',
    description: 'Diagnose failed alert/webhook deliveries for an organization.',
    inputSchema: FailedWebhooksSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async failedWebhookDeliveries(input: z.infer<typeof FailedWebhooksSchema>) {
    const res = await this.webhooks.listForOrg(input.orgId, { status: WebhookDeliveryStatusENUM.FAILED, limit: input.limit ?? 50 });
    return {
      orgId: input.orgId,
      count: res.items.length,
      deliveries: res.items.map((d) => ({
        id: d.id,
        eventType: d.eventType,
        url: d.url,
        status: d.status,
        httpStatus: d.httpStatus,
        attempts: d.attempts,
        errorMessage: d.errorMessage,
        createdAt: d.createdAt.toISOString(),
      })),
    };
  }

  @AgentFunction({
    name: 'admin_run_integrity_check',
    description: 'Run the sampled ledger/rollup integrity check and report any detected drift count.',
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_run_integrity_check',
    description: 'Run the sampled ledger/rollup integrity check and report any detected drift count.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async runIntegrityCheck() {
    return this.integrity.run();
  }

  @AgentFunction({
    name: 'admin_propose_credit_grant',
    description: 'Propose (dry-run only; NEVER executes automatically) a credit grant or ADJUSTMENT clawback. Returns a proposal requiring explicit human confirmation.',
    inputSchema: ProposeCreditGrantSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_propose_credit_grant',
    description: 'Propose (dry-run only; NEVER executes automatically) a credit grant or ADJUSTMENT clawback. Returns a proposal requiring explicit human confirmation.',
    inputSchema: ProposeCreditGrantSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async proposeCreditGrant(input: z.infer<typeof ProposeCreditGrantSchema>, ctx: AgentFunctionContext | McpContext) {
    const apiKeyId = callerApiKeyId(ctx as DualToolContext);
    const [org, bal] = await Promise.all([
      this.orgs.get(input.orgId),
      this.ledger.periodBalance(input.orgId),
    ]);
    const delta = BigInt(input.amountCredits);
    const projectedGranted = bal.grantedCredits + delta;

    return this.proposals.createProposal({
      action: 'credit_grant',
      targetOrgId: org.id,
      createdByApiKeyId: apiKeyId,
      summary: `Grant ${delta.toString()} credits (${input.source}) to ${org.name}: ${input.reason}`,
      dryRunDiff: {
        orgName: org.name,
        source: input.source,
        deltaCredits: formatWholeCredits(delta),
        currentGrantedCredits: formatWholeCredits(bal.grantedCredits),
        projectedGrantedCredits: formatWholeCredits(projectedGranted),
        reason: input.reason,
        expiresAt: input.expiresAt ?? null,
        periodKey: input.periodKey ?? null,
      },
      payload: {
        orgId: org.id,
        source: input.source,
        amountCredits: delta.toString(),
        expiresAt: input.expiresAt ?? null,
        periodKey: input.periodKey ?? null,
        metadata: { reason: input.reason, proposedVia: 'ai-copilot' },
      },
    });
  }

  @AgentFunction({
    name: 'admin_propose_credit_rate_card_publish',
    description: 'Propose (dry-run only) publishing a DRAFT credit rate card after checking its margin floor readout.',
    inputSchema: ProposeRateCardPublishSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_propose_credit_rate_card_publish',
    description: 'Propose (dry-run only) publishing a DRAFT credit rate card after checking its margin floor readout.',
    inputSchema: ProposeRateCardPublishSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async proposeRateCardPublish(input: z.infer<typeof ProposeRateCardPublishSchema>, ctx: AgentFunctionContext | McpContext) {
    const apiKeyId = callerApiKeyId(ctx as DualToolContext);
    const [card, readout] = await Promise.all([
      this.rateCards.getById(input.rateCardId),
      this.rateCards.marginReadout(input.rateCardId),
    ]);
    return this.proposals.createProposal({
      action: 'credit_rate_card_publish',
      targetOrgId: null,
      createdByApiKeyId: apiKeyId,
      summary: `Publish credit rate card ${card.slug}@${card.version} (blended margin ${readout.blendedMarginBps} bps, admissible=${readout.admissible})`,
      dryRunDiff: {
        rateCardId: card.id,
        slug: card.slug,
        version: card.version,
        currentStatus: card.status,
        proposedStatus: CreditRateCardStatusENUM.PUBLISHED,
        expectedRevision: input.expectedRevision,
        currentRevision: card.revision,
        marginReadout: readout,
      },
      payload: {
        rateCardId: card.id,
        expectedRevision: input.expectedRevision,
      },
    });
  }

  @AgentFunction({
    name: 'admin_propose_credit_rate_card_retire',
    description: 'Propose (dry-run only) retiring a PUBLISHED credit rate card.',
    inputSchema: ProposeRateCardRetireSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_propose_credit_rate_card_retire',
    description: 'Propose (dry-run only) retiring a PUBLISHED credit rate card.',
    inputSchema: ProposeRateCardRetireSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async proposeRateCardRetire(input: z.infer<typeof ProposeRateCardRetireSchema>, ctx: AgentFunctionContext | McpContext) {
    const apiKeyId = callerApiKeyId(ctx as DualToolContext);
    const card = await this.rateCards.getById(input.rateCardId);
    return this.proposals.createProposal({
      action: 'credit_rate_card_retire',
      targetOrgId: null,
      createdByApiKeyId: apiKeyId,
      summary: `Retire credit rate card ${card.slug}@${card.version}`,
      dryRunDiff: {
        rateCardId: card.id,
        slug: card.slug,
        version: card.version,
        currentStatus: card.status,
        proposedStatus: CreditRateCardStatusENUM.RETIRED,
      },
      payload: { rateCardId: card.id },
    });
  }
}

// Re-export formatCents usage guard check (keeps formatter import clean if expanded).
export { formatCents };
