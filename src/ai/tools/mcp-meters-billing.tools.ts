import { BadRequestException, Injectable, NotFoundException, UseGuards, UseInterceptors } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Tool, type McpContext } from '@nestjs/mcp';
import {
  BillingSubmissionStatusENUM,
  BillingTargetCadenceENUM,
  BillingTargetTypeENUM,
  ChargeCadenceENUM,
  ChargeKindENUM,
  MeterAggregationENUM,
  MeterCapWindowENUM,
  MeterEventSourceENUM,
  MeterRateCardStatusENUM,
  PricingModelENUM,
  type BillingTargetConfigDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { Repository } from 'typeorm';
import { z } from 'zod';
import { serializeRun } from '../../billing-export/controllers/admin-billing-export.controller.js';
import { BillingExportRun } from '../../billing-export/entities/billing-export-run.entity.js';
import { BillingExportService } from '../../billing-export/services/billing-export.service.js';
import {
  BillingTargetsService,
  toBillingSubmissionDTO,
  toBillingTargetDTO,
} from '../../billing-targets/services/billing-targets.service.js';
import {
  toMeterDTO,
  toMeterEventRowDTO,
  toMeterRateCardDTO,
  toOrgFeeScheduleDTO,
  toOrgMeterCapDTO,
} from '../../meters/dto/meters.dto.js';
import { MeterAggregationService } from '../../meters/services/meter-aggregation.service.js';
import { MeterAnalyticsService } from '../../meters/services/meter-analytics.service.js';
import { MeterCapService } from '../../meters/services/meter-cap.service.js';
import { MeterEventsService } from '../../meters/services/meter-events.service.js';
import { MetersService } from '../../meters/services/meters.service.js';
import { OrgFeeSchedulesService } from '../../meters/services/org-fee-schedules.service.js';
import { AiToolAuditInterceptor } from '../interceptors/ai-tool-audit.interceptor.js';
import { McpScopes, type McpRequestLike } from '../mcp/mcp-auth.types.js';
import { McpScopeGuard } from '../mcp/mcp-scope.guard.js';

const IdSchema = z.object({ id: z.string().uuid() });
const OrgIdSchema = z.object({ orgId: z.string().uuid() });

const CreateMeterSchema = z.object({
  slug: z.string().min(1).max(64),
  displayName: z.string().min(1).max(128),
  unit: z.string().min(1).max(64),
  aggregation: z.nativeEnum(MeterAggregationENUM),
  description: z.string().max(2000).optional(),
  featureKey: z.string().max(64).nullable().optional(),
});

const UpdateMeterSchema = z.object({
  id: z.string().uuid(),
  displayName: z.string().min(1).max(128).optional(),
  unit: z.string().min(1).max(64).optional(),
  description: z.string().max(2000).nullable().optional(),
  featureKey: z.string().max(64).nullable().optional(),
  isActive: z.boolean().optional(),
});

const MeterIdSchema = z.object({ meterId: z.string().uuid() });

const PricingTierSchema = z.object({
  upToUnitsMicro: z.string().regex(/^\d+$/).nullable(),
  unitPriceMicroCents: z.string().regex(/^\d+$/),
  flatFeeCents: z.string().regex(/^\d+$/).optional(),
});

const CreateMeterRateCardSchema = z.object({
  meterId: z.string().uuid(),
  orgId: z.string().uuid().nullable().optional(),
  version: z.string().min(1).max(32),
  pricingModel: z.nativeEnum(PricingModelENUM),
  currency: z.string().max(8).optional(),
  unitPriceMicroCents: z.string().regex(/^\d+$/).optional(),
  packageSizeMicro: z.string().regex(/^\d+$/).nullable().optional(),
  includedQuantity: z.string().optional(),
  minimumChargeCents: z.string().regex(/^\d+$/).nullable().optional(),
  maximumChargeCents: z.string().regex(/^\d+$/).nullable().optional(),
  tiers: z.array(PricingTierSchema).nullable().optional(),
  effectiveFrom: z.string().optional(),
});

const RateCardActionSchema = z.object({
  id: z.string().uuid(),
  dryRun: z.boolean().optional(),
});

const SimulateMeterRateCardSchema = z.object({
  id: z.string().uuid(),
  quantity: z.string().min(1),
});

const RecordMeterEventSchema = z.object({
  orgId: z.string().uuid(),
  meterSlug: z.string().min(1).max(64),
  occurredAt: z.string(),
  quantity: z.string().min(1),
  idempotencyKey: z.string().min(1).max(200).describe('Required idempotency key for event deduplication'),
  subjectId: z.string().max(200).optional(),
  source: z.nativeEnum(MeterEventSourceENUM).optional(),
  description: z.string().max(2000).optional(),
  actorId: z.string().max(200).optional(),
  dimensions: z.record(z.string(), z.unknown()).optional(),
  billable: z.boolean().optional(),
  waivedReason: z.string().max(32).optional(),
});

const ListOrgMeterEventsSchema = z.object({
  orgId: z.string().uuid(),
  meterSlug: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
});

const VoidMeterEventSchema = z.object({
  orgId: z.string().uuid(),
  eventId: z.string().uuid(),
  reason: z.string().min(1).max(200).describe('Mandatory audit reason for voiding event'),
});

const OrgDateRangeSchema = z.object({
  orgId: z.string().uuid(),
  from: z.string(),
  to: z.string(),
});

const OrgMeterBreakdownSchema = z.object({
  orgId: z.string().uuid(),
  meterSlug: z.string().min(1),
  from: z.string(),
  to: z.string(),
  granularity: z.enum(['day', 'hour']).optional(),
  groupBy: z.string().optional(),
});

const CrossOrgRatingSummarySchema = z.object({
  from: z.string(),
  to: z.string(),
  onlyActive: z.boolean().optional(),
});

const CreateFeeScheduleSchema = z.object({
  orgId: z.string().uuid(),
  kind: z.nativeEnum(ChargeKindENUM),
  cadence: z.nativeEnum(ChargeCadenceENUM),
  sku: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  amountCents: z.string().regex(/^\d+$/),
  currency: z.string().max(8).optional(),
  featureKey: z.string().max(64).nullable().optional(),
  effectiveFrom: z.string(),
  effectiveTo: z.string().nullable().optional(),
});

const UpdateFeeScheduleSchema = z.object({
  orgId: z.string().uuid(),
  feeId: z.string().uuid(),
  name: z.string().min(1).max(200).optional(),
  amountCents: z.string().regex(/^\d+$/).optional(),
  featureKey: z.string().max(64).nullable().optional(),
  effectiveTo: z.string().nullable().optional(),
  isActive: z.boolean().optional(),
});

const DeleteFeeScheduleSchema = z.object({
  orgId: z.string().uuid(),
  feeId: z.string().uuid(),
});

const CreateMeterCapSchema = z.object({
  orgId: z.string().uuid(),
  meterSlug: z.string().min(1).max(64),
  window: z.nativeEnum(MeterCapWindowENUM),
  dimensionKey: z.string().max(128).nullable().optional(),
  dimensionValue: z.string().max(200).nullable().optional(),
  softCap: z.string().nullable().optional(),
  hardCap: z.string().nullable().optional(),
  thresholdPercents: z.array(z.number().int().min(1).max(100)).max(10).optional(),
  enforceHardCap: z.boolean().optional(),
});

const UpdateMeterCapSchema = z.object({
  orgId: z.string().uuid(),
  capId: z.string().uuid(),
  softCap: z.string().nullable().optional(),
  hardCap: z.string().nullable().optional(),
  thresholdPercents: z.array(z.number().int().min(1).max(100)).max(10).optional(),
  enforceHardCap: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

const DeleteMeterCapSchema = z.object({
  orgId: z.string().uuid(),
  capId: z.string().uuid(),
});

const ListBillingTargetsSchema = z.object({
  orgId: z.string().uuid().optional(),
});

const CreateBillingTargetSchema = z.object({
  orgId: z.string().uuid().nullable().optional(),
  name: z.string().min(1).max(200),
  type: z.nativeEnum(BillingTargetTypeENUM),
  cadence: z.nativeEnum(BillingTargetCadenceENUM).optional(),
  isActive: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()),
});

const UpdateBillingTargetSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(200).optional(),
  cadence: z.nativeEnum(BillingTargetCadenceENUM).optional(),
  isActive: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

const PreviewBillingTargetSchema = z.object({
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  from: z.string(),
  to: z.string(),
});

const SubmitBillingTargetSchema = z.object({
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  from: z.string(),
  to: z.string(),
  idempotencyKey: z.string().min(1).max(200).describe('Required idempotency key'),
  dryRun: z.boolean().optional(),
});

const ListBillingSubmissionsSchema = z.object({
  targetId: z.string().uuid().optional(),
  orgId: z.string().uuid().optional(),
  status: z.nativeEnum(BillingSubmissionStatusENUM).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
});

const ListBillingExportsSchema = z.object({
  orgId: z.string().uuid().optional(),
  status: z.enum(['pending', 'delivered', 'failed']).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
});

const TriggerBillingExportSchema = z.object({
  orgId: z.string().uuid(),
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'period must be YYYY-MM'),
});

@Injectable()
@UseGuards(McpScopeGuard)
@UseInterceptors(AiToolAuditInterceptor)
export class McpMetersBillingTools {
  constructor(
    private readonly meters: MetersService,
    private readonly events: MeterEventsService,
    private readonly fees: OrgFeeSchedulesService,
    private readonly caps: MeterCapService,
    private readonly agg: MeterAggregationService,
    private readonly analytics: MeterAnalyticsService,
    private readonly billingTargets: BillingTargetsService,
    private readonly billingExport: BillingExportService,
    @InjectRepository(BillingExportRun)
    private readonly exportRunRepo: Repository<BillingExportRun>,
  ) {}

  // Meters & meter rate cards
  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_meters',
    description: 'List all configured billable meters.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listMeters() {
    const rows = await this.meters.listMeters();
    return { items: rows.map(toMeterDTO), nextCursor: null };
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_create_meter',
    description: 'Create a billable meter (SUM, COUNT, UNIQUE_COUNT, MAX, LAST, TIME_WEIGHTED).',
    inputSchema: CreateMeterSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createMeter(input: z.infer<typeof CreateMeterSchema>) {
    return toMeterDTO(await this.meters.createMeter(input));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_update_meter',
    description: 'Update meter display metadata or active status.',
    inputSchema: UpdateMeterSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updateMeter(input: z.infer<typeof UpdateMeterSchema>) {
    const { id, ...dto } = input;
    return toMeterDTO(await this.meters.updateMeter(id, dto));
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_meter_rate_cards',
    description: 'List rate cards for a meter.',
    inputSchema: MeterIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listMeterRateCards(input: z.infer<typeof MeterIdSchema>) {
    const rows = await this.meters.listRateCards(input.meterId);
    return { items: rows.map(toMeterRateCardDTO), nextCursor: null };
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_create_meter_rate_card',
    description: 'Create a DRAFT meter rate card (PER_UNIT, PACKAGE, GRADUATED, or VOLUME).',
    inputSchema: CreateMeterRateCardSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createMeterRateCard(input: z.infer<typeof CreateMeterRateCardSchema>) {
    const { meterId, ...dto } = input;
    return toMeterRateCardDTO(await this.meters.createRateCard(meterId, dto));
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_publish_meter_rate_card',
    description: 'Publish a DRAFT meter rate card. Supports dryRun.',
    inputSchema: RateCardActionSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async publishMeterRateCard(input: z.infer<typeof RateCardActionSchema>) {
    if (input.dryRun) {
      const card = await this.meters.getRateCardById(input.id);
      return {
        dryRun: true,
        rateCard: toMeterRateCardDTO(card),
        proposedStatus: MeterRateCardStatusENUM.PUBLISHED,
      };
    }
    return toMeterRateCardDTO(await this.meters.publishRateCard(input.id));
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_retire_meter_rate_card',
    description: 'Retire a PUBLISHED meter rate card. Supports dryRun.',
    inputSchema: RateCardActionSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async retireMeterRateCard(input: z.infer<typeof RateCardActionSchema>) {
    if (input.dryRun) {
      const card = await this.meters.getRateCardById(input.id);
      return {
        dryRun: true,
        rateCard: toMeterRateCardDTO(card),
        proposedStatus: MeterRateCardStatusENUM.RETIRED,
      };
    }
    return toMeterRateCardDTO(await this.meters.retireRateCard(input.id));
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_simulate_meter_rate_card',
    description: 'Simulate rated cost and credits for a meter rate card and sample quantity.',
    inputSchema: SimulateMeterRateCardSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async simulateMeterRateCard(input: z.infer<typeof SimulateMeterRateCardSchema>) {
    return this.meters.simulateRateCard(input.id, input.quantity);
  }

  // Meter events & rating
  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_record_meter_event',
    description: 'Record a manual meter event on behalf of an org. Requires idempotencyKey.',
    inputSchema: RecordMeterEventSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async recordMeterEvent(input: z.infer<typeof RecordMeterEventSchema>) {
    const { orgId, billable, waivedReason, ...rest } = input;
    return this.events.record(orgId, rest, {
      billable,
      waivedReason,
      defaultSource: MeterEventSourceENUM.MANUAL,
      allowPastSkew: true,
    });
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_org_meter_events',
    description: 'List submitted meter events for an organization.',
    inputSchema: ListOrgMeterEventsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listOrgMeterEvents(input: z.infer<typeof ListOrgMeterEventsSchema>) {
    const { orgId, ...opts } = input;
    const page = await this.events.listForOrg(orgId, opts);
    return { items: page.items.map(toMeterEventRowDTO), nextCursor: page.nextCursor };
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_void_meter_event',
    description: 'Void a submitted meter event so it is excluded from billing and rating. Requires reason.',
    inputSchema: VoidMeterEventSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async voidMeterEvent(input: z.infer<typeof VoidMeterEventSchema>, ctx?: McpContext) {
    const req = ctx?.request as McpRequestLike | undefined;
    const actorId = req?.mcpPrincipal?.actorId ?? req?.apiKeyId ?? null;
    return toMeterEventRowDTO(await this.events.voidEvent(input.orgId, input.eventId, input.reason, actorId));
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_org_rating_summary',
    description: 'Build canonical rated billing summary (LLM + meters + fees) for an org and period.',
    inputSchema: OrgDateRangeSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getOrgRatingSummary(input: z.infer<typeof OrgDateRangeSchema>) {
    const fromDate = new Date(input.from);
    const toDate = new Date(input.to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate >= toDate) {
      throw new BadRequestException('from and to must be valid ISO-8601 dates with from < to');
    }
    return this.agg.buildOrgPeriodSummary(input.orgId, fromDate, toDate);
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_org_meter_breakdown',
    description: 'Time-bucketed meter usage breakdown for an org with optional dimension/subject grouping.',
    inputSchema: OrgMeterBreakdownSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getOrgMeterBreakdown(input: z.infer<typeof OrgMeterBreakdownSchema>) {
    const { orgId, ...opts } = input;
    return this.analytics.getMeterBreakdown(orgId, opts);
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_cross_org_rating_summary',
    description: 'Cross-org rated revenue summary (LLM + meters + base/flat fees) for a period.',
    inputSchema: CrossOrgRatingSummarySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async crossOrgRatingSummary(input: z.infer<typeof CrossOrgRatingSummarySchema>) {
    const fromDate = new Date(input.from);
    const toDate = new Date(input.to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate >= toDate) {
      throw new BadRequestException('from and to must be valid ISO-8601 dates with from < to');
    }
    return this.analytics.getCrossOrgRatingSummary(fromDate, toDate, {
      onlyActive: input.onlyActive ?? true,
    });
  }

  // Fee schedules
  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_org_fee_schedules',
    description: 'List base and flat fee schedules for an organization.',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listOrgFeeSchedules(input: z.infer<typeof OrgIdSchema>) {
    const rows = await this.fees.listForOrg(input.orgId);
    return { items: rows.map(toOrgFeeScheduleDTO), nextCursor: null };
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_create_org_fee_schedule',
    description: 'Create a recurring base fee or flat fee schedule for an organization.',
    inputSchema: CreateFeeScheduleSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createOrgFeeSchedule(input: z.infer<typeof CreateFeeScheduleSchema>) {
    const { orgId, ...dto } = input;
    return toOrgFeeScheduleDTO(await this.fees.create(orgId, dto));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_update_org_fee_schedule',
    description: 'Update an organization fee schedule.',
    inputSchema: UpdateFeeScheduleSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updateOrgFeeSchedule(input: z.infer<typeof UpdateFeeScheduleSchema>) {
    const { orgId, feeId, ...dto } = input;
    return toOrgFeeScheduleDTO(await this.fees.update(orgId, feeId, dto));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_delete_org_fee_schedule',
    description: 'Delete an organization fee schedule.',
    inputSchema: DeleteFeeScheduleSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async deleteOrgFeeSchedule(input: z.infer<typeof DeleteFeeScheduleSchema>) {
    await this.fees.remove(input.orgId, input.feeId);
    return { deleted: true, orgId: input.orgId, feeId: input.feeId };
  }

  // Meter caps
  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_org_meter_caps',
    description: 'List soft and hard meter caps for an organization.',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listOrgMeterCaps(input: z.infer<typeof OrgIdSchema>) {
    const rows = await this.caps.listForOrg(input.orgId);
    return { items: rows.map(toOrgMeterCapDTO), nextCursor: null };
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_create_org_meter_cap',
    description: 'Create a soft/hard meter cap for an organization.',
    inputSchema: CreateMeterCapSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createOrgMeterCap(input: z.infer<typeof CreateMeterCapSchema>) {
    const { orgId, ...dto } = input;
    return toOrgMeterCapDTO(await this.caps.create(orgId, dto));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_update_org_meter_cap',
    description: 'Update an organization meter cap.',
    inputSchema: UpdateMeterCapSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updateOrgMeterCap(input: z.infer<typeof UpdateMeterCapSchema>) {
    const { orgId, capId, ...dto } = input;
    return toOrgMeterCapDTO(await this.caps.update(orgId, capId, dto));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_delete_org_meter_cap',
    description: 'Delete an organization meter cap.',
    inputSchema: DeleteMeterCapSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async deleteOrgMeterCap(input: z.infer<typeof DeleteMeterCapSchema>) {
    await this.caps.remove(input.orgId, input.capId);
    return { deleted: true, orgId: input.orgId, capId: input.capId };
  }

  // Billing targets & exports
  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_billing_targets',
    description: 'List billing submission targets (secrets redacted).',
    inputSchema: ListBillingTargetsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listBillingTargets(input: z.infer<typeof ListBillingTargetsSchema>) {
    const rows = await this.billingTargets.listTargets(input.orgId);
    return { items: rows.map(toBillingTargetDTO), nextCursor: null };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_billing_target',
    description: 'Get a billing submission target by ID (secrets redacted).',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getBillingTarget(input: z.infer<typeof IdSchema>) {
    return toBillingTargetDTO(await this.billingTargets.getTargetById(input.id));
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_create_billing_target',
    description: 'Create a CSV_TEMPLATE, HTTP_MAPPED, or STRIPE billing submission target.',
    inputSchema: CreateBillingTargetSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createBillingTarget(input: z.infer<typeof CreateBillingTargetSchema>) {
    return toBillingTargetDTO(
      await this.billingTargets.createTarget({
        ...input,
        config: input.config as unknown as BillingTargetConfigDTO,
      }),
    );
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_update_billing_target',
    description: 'Update a billing submission target (preserves existing secrets when omitted).',
    inputSchema: UpdateBillingTargetSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updateBillingTarget(input: z.infer<typeof UpdateBillingTargetSchema>) {
    const { id, config, ...rest } = input;
    return toBillingTargetDTO(
      await this.billingTargets.updateTarget(id, {
        ...rest,
        ...(config !== undefined ? { config: config as unknown as BillingTargetConfigDTO } : {}),
      }),
    );
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_delete_billing_target',
    description: 'Delete a billing submission target.',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  })
  async deleteBillingTarget(input: z.infer<typeof IdSchema>) {
    await this.billingTargets.deleteTarget(input.id);
    return { deleted: true, id: input.id };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_preview_billing_target',
    description: 'Dry-run preview rendered CSV, mapped JSON, or Stripe requests for a billing target.',
    inputSchema: PreviewBillingTargetSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async previewBillingTarget(input: z.infer<typeof PreviewBillingTargetSchema>) {
    const { id, ...dto } = input;
    return this.billingTargets.preview(id, dto);
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_submit_billing_target',
    description: 'Submit rated period summary to a billing target. Requires idempotencyKey. Supports dryRun.',
    inputSchema: SubmitBillingTargetSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async submitBillingTarget(input: z.infer<typeof SubmitBillingTargetSchema>) {
    const { id, orgId, from, to, idempotencyKey, dryRun } = input;
    if (dryRun) {
      const preview = await this.billingTargets.preview(id, { orgId, from, to });
      return { dryRun: true, idempotencyKey, preview };
    }
    const submission = await this.billingTargets.submit(id, { orgId, from, to, idempotencyKey });
    return { ...toBillingSubmissionDTO(submission), idempotencyKey };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_billing_submissions',
    description: 'List billing target submission history.',
    inputSchema: ListBillingSubmissionsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listBillingSubmissions(input: z.infer<typeof ListBillingSubmissionsSchema>) {
    const page = await this.billingTargets.listSubmissions(input);
    return { items: page.items.map(toBillingSubmissionDTO), nextCursor: page.nextCursor };
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_replay_billing_submission',
    description: 'Replay a previous or failed billing submission.',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async replayBillingSubmission(input: z.infer<typeof IdSchema>) {
    return toBillingSubmissionDTO(await this.billingTargets.replaySubmission(input.id));
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_billing_exports',
    description: 'List monthly billing export runs across organizations.',
    inputSchema: ListBillingExportsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listBillingExports(input: z.infer<typeof ListBillingExportsSchema>) {
    const { items, nextCursor } = await this.billingExport.listAll(input);
    return { items: items.map(serializeRun), nextCursor };
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_trigger_billing_export',
    description: 'Manually trigger or re-run a past completed monthly billing export (YYYY-MM).',
    inputSchema: TriggerBillingExportSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async triggerBillingExport(input: z.infer<typeof TriggerBillingExportSchema>) {
    const [yearStr, monthStr] = input.period.split('-');
    const year = Number(yearStr);
    const periodStart = new Date(Date.UTC(year, Number(monthStr) - 1, 1));
    if (year < 2000) {
      throw new BadRequestException(`Implausible period year ${year}. Only years 2000 and later are accepted.`);
    }
    const currentMonthStart = this.billingExport.currentMonthStart();
    if (periodStart >= currentMonthStart) {
      throw new BadRequestException(
        `Cannot export an incomplete month. period '${input.period}' starts at or after ${currentMonthStart.toISOString().slice(0, 7)}.`,
      );
    }
    const runId = await this.billingExport.enqueueRerun(input.orgId, periodStart);
    const run = await this.exportRunRepo.findOne({ where: { id: runId } });
    if (!run) {
      throw new NotFoundException(`Billing export run ${runId} not found after upsert`);
    }
    return serializeRun(run);
  }
}
