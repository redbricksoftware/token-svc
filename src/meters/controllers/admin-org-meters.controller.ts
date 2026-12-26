import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type {
  MeterCapCheckResponseDTO,
  MeterEventRowDTO,
  MeterUsageBreakdownResponseDTO,
  OrgFeeScheduleDTO,
  OrgMeterCapDTO,
  OrgPeriodRatingSummaryDTO,
  PageResultDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import type { RequestWithApiAuth } from '../../auth/guards/auth-context.helper.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import {
  CreateOrgFeeScheduleDto,
  CreateOrgMeterCapDto,
  MeterCapCheckRequestDto,
  toMeterEventRowDTO,
  toOrgFeeScheduleDTO,
  toOrgMeterCapDTO,
  UpdateOrgFeeScheduleDto,
  UpdateOrgMeterCapDto,
  VoidMeterEventDto,
} from '../dto/meters.dto.js';
import { MeterAggregationService } from '../services/meter-aggregation.service.js';
import { MeterAnalyticsService } from '../services/meter-analytics.service.js';
import { MeterCapService } from '../services/meter-cap.service.js';
import { MeterEventsService } from '../services/meter-events.service.js';
import { OrgFeeSchedulesService } from '../services/org-fee-schedules.service.js';

@ApiTags('admin · org metering')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/organizations/:orgId')
export class AdminOrgMetersController {
  constructor(
    private readonly events: MeterEventsService,
    private readonly fees: OrgFeeSchedulesService,
    private readonly caps: MeterCapService,
    private readonly agg: MeterAggregationService,
    private readonly analytics: MeterAnalyticsService,
  ) {}

  @Get('meter-events')
  @ApiOperation({ summary: 'List submitted meter events for an organization.' })
  async listMeterEvents(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Query('meterSlug') meterSlug?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ): Promise<PageResultDTO<MeterEventRowDTO>> {
    const limit = limitRaw ? Number(limitRaw) : undefined;
    if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
      throw new BadRequestException('limit must be a positive finite number');
    }
    const page = await this.events.listForOrg(orgId, { meterSlug, from, to, limit, cursor });
    return { items: page.items.map(toMeterEventRowDTO), nextCursor: page.nextCursor };
  }

  @Post('meter-events/:eventId/void')
  @HttpCode(200)
  @ApiOperation({ summary: 'Void a submitted meter event so it is excluded from billing and rating.' })
  async voidMeterEvent(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('eventId', new ParseUUIDPipe()) eventId: string,
    @Body() dto: VoidMeterEventDto,
    @Req() req?: RequestWithApiAuth,
  ): Promise<MeterEventRowDTO> {
    const actorId = req?.apiKeyId ?? req?.apiKey?.id ?? null;
    return toMeterEventRowDTO(await this.events.voidEvent(orgId, eventId, dto.reason, actorId));
  }

  @Get('rating-summary')
  @ApiOperation({ summary: 'Build canonical rated billing summary (LLM + meters + base/flat fees) for a period.' })
  @ApiQuery({ name: 'from', required: true })
  @ApiQuery({ name: 'to', required: true })
  getRatingSummary(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ): Promise<OrgPeriodRatingSummaryDTO> {
    const fromDate = new Date(from);
    const toDate = new Date(to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate >= toDate) {
      throw new BadRequestException('from and to must be valid ISO-8601 dates with from < to');
    }
    return this.agg.buildOrgPeriodSummary(orgId, fromDate, toDate);
  }

  @Get('meter-usage/breakdown')
  @ApiOperation({ summary: 'Time-bucketed meter usage breakdown with optional dimension/subject grouping.' })
  @ApiQuery({ name: 'meterSlug', required: true })
  @ApiQuery({ name: 'from', required: true })
  @ApiQuery({ name: 'to', required: true })
  @ApiQuery({ name: 'granularity', required: false, enum: ['day', 'hour'] })
  @ApiQuery({ name: 'groupBy', required: false })
  getMeterBreakdown(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Query('meterSlug') meterSlug: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('granularity') granularity?: 'day' | 'hour',
    @Query('groupBy') groupBy?: string,
  ): Promise<MeterUsageBreakdownResponseDTO> {
    if (!meterSlug) throw new BadRequestException('meterSlug is required');
    return this.analytics.getMeterBreakdown(orgId, { meterSlug, from, to, granularity, groupBy });
  }

  @Get('fee-schedules')
  @ApiOperation({ summary: 'List base and flat fee schedules for an organization.' })
  async listFees(@Param('orgId', new ParseUUIDPipe()) orgId: string): Promise<PageResultDTO<OrgFeeScheduleDTO>> {
    const rows = await this.fees.listForOrg(orgId);
    return { items: rows.map(toOrgFeeScheduleDTO), nextCursor: null };
  }

  @Post('fee-schedules')
  @ApiOperation({ summary: 'Create a recurring base fee or flat fee schedule for an organization.' })
  async createFee(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: CreateOrgFeeScheduleDto,
  ): Promise<OrgFeeScheduleDTO> {
    return toOrgFeeScheduleDTO(await this.fees.create(orgId, dto));
  }

  @Patch('fee-schedules/:feeId')
  @ApiOperation({ summary: 'Update an organization fee schedule.' })
  async updateFee(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('feeId', new ParseUUIDPipe()) feeId: string,
    @Body() dto: UpdateOrgFeeScheduleDto,
  ): Promise<OrgFeeScheduleDTO> {
    return toOrgFeeScheduleDTO(await this.fees.update(orgId, feeId, dto));
  }

  @Delete('fee-schedules/:feeId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete an organization fee schedule.' })
  async deleteFee(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('feeId', new ParseUUIDPipe()) feeId: string,
  ): Promise<void> {
    await this.fees.remove(orgId, feeId);
  }

  @Get('meter-caps')
  @ApiOperation({ summary: 'List soft/hard meter and dimension caps for an organization.' })
  async listCaps(@Param('orgId', new ParseUUIDPipe()) orgId: string): Promise<PageResultDTO<OrgMeterCapDTO>> {
    const rows = await this.caps.listForOrg(orgId);
    return { items: rows.map(toOrgMeterCapDTO), nextCursor: null };
  }

  @Post('meter-caps')
  @ApiOperation({ summary: 'Create a soft/hard cap for a meter (optionally scoped to a dimension).' })
  async createCap(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: CreateOrgMeterCapDto,
  ): Promise<OrgMeterCapDTO> {
    return toOrgMeterCapDTO(await this.caps.create(orgId, dto));
  }

  @Patch('meter-caps/:capId')
  @ApiOperation({ summary: 'Update an organization meter cap.' })
  async updateCap(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('capId', new ParseUUIDPipe()) capId: string,
    @Body() dto: UpdateOrgMeterCapDto,
  ): Promise<OrgMeterCapDTO> {
    return toOrgMeterCapDTO(await this.caps.update(orgId, capId, dto));
  }

  @Delete('meter-caps/:capId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete an organization meter cap.' })
  async deleteCap(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('capId', new ParseUUIDPipe()) capId: string,
  ): Promise<void> {
    await this.caps.remove(orgId, capId);
  }

  @Post('meters/:meterSlug/check')
  @HttpCode(200)
  @ApiOperation({ summary: 'Check soft/hard caps for a meter and optional dimension payload.' })
  checkCap(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('meterSlug') meterSlug: string,
    @Body() dto: MeterCapCheckRequestDto,
  ): Promise<MeterCapCheckResponseDTO> {
    return this.caps.check(orgId, meterSlug, dto);
  }
}
