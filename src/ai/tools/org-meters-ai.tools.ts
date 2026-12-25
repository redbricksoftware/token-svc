import { Injectable, UnauthorizedException, UseGuards, UseInterceptors } from '@nestjs/common';
import { AgentFunction, type AgentFunctionContext } from '@nestjs/ai';
import { Tool, type McpContext } from '@nestjs/mcp';
import { z } from 'zod';
import type { RequestWithApiAuth } from '../../auth/guards/auth-context.helper.js';
import { OrgApiKeyGuard } from '../../auth/guards/org-api-key.guard.js';
import { MeterCapService } from '../../meters/services/meter-cap.service.js';
import { MeterEventsService } from '../../meters/services/meter-events.service.js';
import { formatMicroUnits } from '../formatters/ai-money.formatter.js';
import { AiToolAuditInterceptor } from '../interceptors/ai-tool-audit.interceptor.js';

type DualToolContext = Pick<AgentFunctionContext<RequestWithApiAuth, { orgId?: string }>, 'request'> & {
  user?: { orgId?: string };
};

function pinnedOrgId(ctx: DualToolContext): string {
  const orgId = ctx?.user?.orgId ?? ctx?.request?.orgId;
  if (!orgId) {
    throw new UnauthorizedException('Org-scoped caller with orgId required');
  }
  return orgId;
}

const ListMeterEventsSchema = z.object({
  meterSlug: z.string().optional().describe('Optional meter slug filter'),
  from: z.string().optional().describe('Optional ISO-8601 start timestamp'),
  to: z.string().optional().describe('Optional ISO-8601 end timestamp'),
  limit: z.number().int().min(1).max(100).optional().describe('Maximum events to return (default 50)'),
});

/**
 * Standalone-only org-scoped meter tools. Separated from `org-ai.tools.ts` so
 * `token-svc` (which has no `meters/` module) can import the portable AI core
 * directly without modification.
 */
@Injectable()
@UseGuards(OrgApiKeyGuard)
@UseInterceptors(AiToolAuditInterceptor)
export class OrgMetersAiTools {
  constructor(
    private readonly meterEvents: MeterEventsService,
    private readonly meterCaps: MeterCapService,
  ) {}

  @AgentFunction({
    name: 'org_list_meter_events',
    description: 'List recent custom meter events for the authenticated organization with human-readable decimal quantities.',
    inputSchema: ListMeterEventsSchema,
    scopes: ['org'],
  })
  @Tool({
    name: 'org_list_meter_events',
    description: 'List recent custom meter events for the authenticated organization with human-readable decimal quantities.',
    inputSchema: ListMeterEventsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listMeterEvents(input: z.infer<typeof ListMeterEventsSchema>, ctx: AgentFunctionContext | McpContext) {
    const orgId = pinnedOrgId(ctx as DualToolContext);
    const res = await this.meterEvents.listForOrg(orgId, {
      meterSlug: input.meterSlug,
      from: input.from,
      to: input.to,
      limit: input.limit ?? 50,
    });
    return {
      orgId,
      count: res.items.length,
      nextCursor: res.nextCursor,
      events: res.items.map((e) => ({
        id: e.id,
        meterSlug: e.meter?.slug ?? e.meterId,
        quantity: formatMicroUnits(e.quantityMicro),
        occurredAt: e.occurredAt.toISOString(),
        billable: e.billable,
        waivedReason: e.waivedReason ?? null,
        dimensions: e.dimensions ?? null,
      })),
    };
  }

  @AgentFunction({
    name: 'org_check_meter_caps',
    description: 'List configured soft and hard meter caps for the authenticated organization.',
    scopes: ['org'],
  })
  @Tool({
    name: 'org_check_meter_caps',
    description: 'List configured soft and hard meter caps for the authenticated organization.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listMeterCaps(_input: Record<string, never>, ctx: AgentFunctionContext | McpContext) {
    const orgId = pinnedOrgId(ctx as DualToolContext);
    const caps = await this.meterCaps.listForOrg(orgId);
    return {
      orgId,
      count: caps.length,
      caps: caps.map((c) => ({
        id: c.id,
        meterSlug: c.meterSlug,
        window: c.window,
        dimensionKey: c.dimensionKey,
        dimensionValue: c.dimensionValue,
        softCap: c.softCapMicro !== null ? formatMicroUnits(c.softCapMicro) : null,
        hardCap: c.hardCapMicro !== null ? formatMicroUnits(c.hardCapMicro) : null,
        thresholdPercents: c.thresholdPercents,
        enforceHardCap: c.enforceHardCap,
        isActive: c.isActive,
      })),
    };
  }
}
