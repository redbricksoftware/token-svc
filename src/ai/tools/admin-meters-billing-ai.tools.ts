import { Injectable, OnModuleInit, UnauthorizedException, UseGuards, UseInterceptors } from '@nestjs/common';
import { AgentFunction, type AgentFunctionContext } from '@nestjs/ai';
import { Tool, type McpContext } from '@nestjs/mcp';
import { BillingSubmissionStatusENUM, MeterRateCardStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import { z } from 'zod';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import type { RequestWithApiAuth } from '../../auth/guards/auth-context.helper.js';
import { BillingTargetsService } from '../../billing-targets/services/billing-targets.service.js';
import { MeterCapService } from '../../meters/services/meter-cap.service.js';
import { MeterEventsService } from '../../meters/services/meter-events.service.js';
import { MetersService } from '../../meters/services/meters.service.js';
import { formatCents, formatMicroCents, formatMicroCredits, formatMicroUnits } from '../formatters/ai-money.formatter.js';
import { AiToolAuditInterceptor } from '../interceptors/ai-tool-audit.interceptor.js';
import { AiProposalService } from '../services/ai-proposal.service.js';

type DualToolContext = Pick<AgentFunctionContext<RequestWithApiAuth, { apiKeyId?: string }>, 'request'> & {
  user?: { apiKeyId?: string };
};

function callerApiKeyId(ctx: DualToolContext): string {
  const id = ctx?.user?.apiKeyId ?? ctx?.request?.apiKeyId ?? ctx?.request?.apiKey?.id;
  if (!id) {
    throw new UnauthorizedException('Admin API key identity required');
  }
  return id;
}

const SimulateMeterRateSchema = z.object({
  rateCardId: z.string().describe('Meter rate card ID to simulate'),
  quantity: z.string().describe('Decimal quantity string (up to 6 decimal places), e.g. 1250.5'),
});

const PreviewBillingTargetSchema = z.object({
  targetId: z.string().describe('Billing target ID'),
  orgId: z.string().describe('Organization ID to preview billing payload for'),
  from: z.string().describe('ISO-8601 period start timestamp'),
  to: z.string().describe('ISO-8601 period end timestamp'),
});

const FailedSubmissionsSchema = z.object({
  orgId: z.string().optional().describe('Optional org ID filter'),
  targetId: z.string().optional().describe('Optional billing target ID filter'),
  limit: z.number().int().min(1).max(100).optional(),
});

const ProposeMeterCapUpdateSchema = z.object({
  orgId: z.string().describe('Target organization ID'),
  capId: z.string().describe('Existing meter cap ID'),
  softCap: z.string().nullable().optional().describe('New soft cap decimal string (or null to clear)'),
  hardCap: z.string().nullable().optional().describe('New hard cap decimal string (or null to clear)'),
  enforceHardCap: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

const ProposeMeterEventVoidSchema = z.object({
  orgId: z.string().describe('Target organization ID'),
  eventId: z.string().describe('Meter event ID to void'),
  reason: z.string().min(1).max(240).describe('Audit reason for voiding the event'),
});

const ProposeBillingReplaySchema = z.object({
  submissionId: z.string().describe('Failed billing submission ID to replay'),
});

const ProposeMeterRateCardIdSchema = z.object({
  rateCardId: z.string().describe('Meter rate card ID'),
});

/**
 * Standalone-only admin tools for meter rating simulation, billing target
 * previews/diagnostics, and proposal-only mutations. Registers its execution
 * callbacks with `AiProposalService` on module init so `token-svc` keeps a
 * completely meter-free core.
 */
@Injectable()
@UseGuards(AdminApiKeyGuard)
@UseInterceptors(AiToolAuditInterceptor)
export class AdminMetersBillingAiTools implements OnModuleInit {
  constructor(
    private readonly meters: MetersService,
    private readonly meterEvents: MeterEventsService,
    private readonly meterCaps: MeterCapService,
    private readonly billingTargets: BillingTargetsService,
    private readonly proposals: AiProposalService,
  ) {}

  onModuleInit(): void {
    this.proposals.registerExternalHandlers({
      updateMeterCap: (orgId, capId, dto) => this.meterCaps.update(orgId, capId, dto),
      voidMeterEvent: (orgId, eventId, reason) => this.meterEvents.voidEvent(orgId, eventId, reason),
      replayBillingSubmission: (submissionId) => this.billingTargets.replaySubmission(submissionId),
      publishMeterRateCard: (id) => this.meters.publishRateCard(id),
      retireMeterRateCard: (id) => this.meters.retireRateCard(id),
    });
  }

  @AgentFunction({
    name: 'admin_simulate_meter_rate_card',
    description: 'Dry-run rating simulation for a meter rate card and quantity, returning pre-formatted USD, cents, and credits.',
    inputSchema: SimulateMeterRateSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_simulate_meter_rate_card',
    description: 'Dry-run rating simulation for a meter rate card and quantity, returning pre-formatted USD, cents, and credits.',
    inputSchema: SimulateMeterRateSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async simulateMeterRateCard(input: z.infer<typeof SimulateMeterRateSchema>) {
    const res = await this.meters.simulateRateCard(input.rateCardId, input.quantity);
    return {
      ...res,
      total: formatMicroCents(res.totalMicroCents),
      credits: formatMicroCredits(res.creditsMicro),
    };
  }

  @AgentFunction({
    name: 'admin_preview_billing_target',
    description: 'Dry-run preview of the outbound payload a billing target would submit for an organization and period.',
    inputSchema: PreviewBillingTargetSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_preview_billing_target',
    description: 'Dry-run preview of the outbound payload a billing target would submit for an organization and period.',
    inputSchema: PreviewBillingTargetSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async previewBillingTarget(input: z.infer<typeof PreviewBillingTargetSchema>) {
    const res = await this.billingTargets.preview(input.targetId, {
      orgId: input.orgId,
      from: input.from,
      to: input.to,
    });
    return {
      targetId: res.targetId,
      type: res.type,
      contentType: res.contentType,
      lineCount: res.lineCount,
      total: formatCents(res.totalCents),
      outputPreview: res.output,
    };
  }

  @AgentFunction({
    name: 'admin_list_failed_billing_submissions',
    description: 'List failed outbound billing target submissions for diagnostics.',
    inputSchema: FailedSubmissionsSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_list_failed_billing_submissions',
    description: 'List failed outbound billing target submissions for diagnostics.',
    inputSchema: FailedSubmissionsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listFailedSubmissions(input: z.infer<typeof FailedSubmissionsSchema>) {
    const res = await this.billingTargets.listSubmissions({
      orgId: input.orgId,
      targetId: input.targetId,
      status: BillingSubmissionStatusENUM.FAILED,
      limit: input.limit ?? 50,
    });
    return {
      count: res.items.length,
      submissions: res.items.map((s) => ({
        id: s.id,
        targetId: s.targetId,
        orgId: s.orgId,
        periodStart: s.periodStart.toISOString(),
        periodEnd: s.periodEnd.toISOString(),
        attempts: s.attempts,
        total: formatCents(s.totalCents),
        lastError: s.lastError,
        createdAt: s.createdAt.toISOString(),
      })),
    };
  }

  @AgentFunction({
    name: 'admin_propose_meter_cap_update',
    description: 'Propose (dry-run only) updating an organization meter cap. Requires explicit human confirmation.',
    inputSchema: ProposeMeterCapUpdateSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_propose_meter_cap_update',
    description: 'Propose (dry-run only) updating an organization meter cap. Requires explicit human confirmation.',
    inputSchema: ProposeMeterCapUpdateSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async proposeMeterCapUpdate(input: z.infer<typeof ProposeMeterCapUpdateSchema>, ctx: AgentFunctionContext | McpContext) {
    const apiKeyId = callerApiKeyId(ctx as DualToolContext);
    const caps = await this.meterCaps.listForOrg(input.orgId);
    const current = caps.find((c) => c.id === input.capId);
    return this.proposals.createProposal({
      action: 'meter_cap_update',
      targetOrgId: input.orgId,
      createdByApiKeyId: apiKeyId,
      summary: `Update meter cap ${input.capId} for org ${input.orgId}`,
      dryRunDiff: {
        before: current
          ? {
              meterSlug: current.meterSlug,
              window: current.window,
              softCap: current.softCapMicro !== null ? formatMicroUnits(current.softCapMicro) : null,
              hardCap: current.hardCapMicro !== null ? formatMicroUnits(current.hardCapMicro) : null,
              enforceHardCap: current.enforceHardCap,
              isActive: current.isActive,
            }
          : null,
        after: {
          softCap: input.softCap,
          hardCap: input.hardCap,
          enforceHardCap: input.enforceHardCap,
          isActive: input.isActive,
        },
      },
      payload: {
        orgId: input.orgId,
        capId: input.capId,
        dto: {
          softCap: input.softCap,
          hardCap: input.hardCap,
          enforceHardCap: input.enforceHardCap,
          isActive: input.isActive,
        },
      },
    });
  }

  @AgentFunction({
    name: 'admin_propose_meter_event_void',
    description: 'Propose (dry-run only) voiding a meter event. Requires explicit human confirmation.',
    inputSchema: ProposeMeterEventVoidSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_propose_meter_event_void',
    description: 'Propose (dry-run only) voiding a meter event. Requires explicit human confirmation.',
    inputSchema: ProposeMeterEventVoidSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async proposeMeterEventVoid(input: z.infer<typeof ProposeMeterEventVoidSchema>, ctx: AgentFunctionContext | McpContext) {
    const apiKeyId = callerApiKeyId(ctx as DualToolContext);
    return this.proposals.createProposal({
      action: 'meter_event_void',
      targetOrgId: input.orgId,
      createdByApiKeyId: apiKeyId,
      summary: `Void meter event ${input.eventId} for org ${input.orgId}: ${input.reason}`,
      dryRunDiff: { orgId: input.orgId, eventId: input.eventId, reason: input.reason },
      payload: { orgId: input.orgId, eventId: input.eventId, reason: input.reason },
    });
  }

  @AgentFunction({
    name: 'admin_propose_billing_submission_replay',
    description: 'Propose (dry-run only) replaying a failed billing submission. Requires explicit human confirmation.',
    inputSchema: ProposeBillingReplaySchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_propose_billing_submission_replay',
    description: 'Propose (dry-run only) replaying a failed billing submission. Requires explicit human confirmation.',
    inputSchema: ProposeBillingReplaySchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async proposeBillingReplay(input: z.infer<typeof ProposeBillingReplaySchema>, ctx: AgentFunctionContext | McpContext) {
    const apiKeyId = callerApiKeyId(ctx as DualToolContext);
    return this.proposals.createProposal({
      action: 'billing_submission_replay',
      targetOrgId: null,
      createdByApiKeyId: apiKeyId,
      summary: `Replay billing submission ${input.submissionId}`,
      dryRunDiff: { submissionId: input.submissionId },
      payload: { submissionId: input.submissionId },
    });
  }

  @AgentFunction({
    name: 'admin_propose_meter_rate_card_publish',
    description: 'Propose (dry-run only) publishing a DRAFT meter rate card. Requires explicit human confirmation.',
    inputSchema: ProposeMeterRateCardIdSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_propose_meter_rate_card_publish',
    description: 'Propose (dry-run only) publishing a DRAFT meter rate card. Requires explicit human confirmation.',
    inputSchema: ProposeMeterRateCardIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async proposeMeterRateCardPublish(input: z.infer<typeof ProposeMeterRateCardIdSchema>, ctx: AgentFunctionContext | McpContext) {
    const apiKeyId = callerApiKeyId(ctx as DualToolContext);
    const card = await this.meters.getRateCardById(input.rateCardId);
    return this.proposals.createProposal({
      action: 'meter_rate_card_publish',
      targetOrgId: card.orgId,
      createdByApiKeyId: apiKeyId,
      summary: `Publish meter rate card ${card.id} (status ${card.status} -> ${MeterRateCardStatusENUM.PUBLISHED})`,
      dryRunDiff: { rateCardId: card.id, currentStatus: card.status, proposedStatus: MeterRateCardStatusENUM.PUBLISHED },
      payload: { rateCardId: card.id },
    });
  }

  @AgentFunction({
    name: 'admin_propose_meter_rate_card_retire',
    description: 'Propose (dry-run only) retiring a PUBLISHED meter rate card. Requires explicit human confirmation.',
    inputSchema: ProposeMeterRateCardIdSchema,
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_propose_meter_rate_card_retire',
    description: 'Propose (dry-run only) retiring a PUBLISHED meter rate card. Requires explicit human confirmation.',
    inputSchema: ProposeMeterRateCardIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async proposeMeterRateCardRetire(input: z.infer<typeof ProposeMeterRateCardIdSchema>, ctx: AgentFunctionContext | McpContext) {
    const apiKeyId = callerApiKeyId(ctx as DualToolContext);
    const card = await this.meters.getRateCardById(input.rateCardId);
    return this.proposals.createProposal({
      action: 'meter_rate_card_retire',
      targetOrgId: card.orgId,
      createdByApiKeyId: apiKeyId,
      summary: `Retire meter rate card ${card.id} (status ${card.status} -> ${MeterRateCardStatusENUM.RETIRED})`,
      dryRunDiff: { rateCardId: card.id, currentStatus: card.status, proposedStatus: MeterRateCardStatusENUM.RETIRED },
      payload: { rateCardId: card.id },
    });
  }
}
