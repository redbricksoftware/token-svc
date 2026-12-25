import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type {
  MeterUsageBreakdownResponseDTO,
  OrgEntitlementsSnapshotDTO,
  OrgPeriodRatingSummaryDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { CurrentOrg } from '../../auth/decorators/current-org.decorator.js';
import { OrgApiKeyGuard } from '../../auth/guards/org-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { MeterAggregationService } from '../../meters/services/meter-aggregation.service.js';
import { MeterAnalyticsService } from '../../meters/services/meter-analytics.service.js';
import { PlansService } from '../services/plans.service.js';

@ApiTags('entitlements & self-service usage')
@ApiSecurity('orgKey')
@UseGuards(OrgApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
@Controller('v1')
export class OrgEntitlementsController {
  constructor(
    private readonly plans: PlansService,
    private readonly agg: MeterAggregationService,
    private readonly analytics: MeterAnalyticsService,
  ) {}

  @Get('entitlements')
  @ApiOperation({ summary: 'Unified entitlements snapshot (plan, feature flags, meter cap utilization, credits).' })
  getEntitlements(@CurrentOrg() orgId: string): Promise<OrgEntitlementsSnapshotDTO> {
    return this.plans.resolveOrgEntitlements(orgId);
  }

  @Get('meter-usage/summary')
  @ApiOperation({ summary: 'Self-service rated period summary (LLM + meters + fees) for the authenticated org.' })
  @ApiQuery({ name: 'from', required: true })
  @ApiQuery({ name: 'to', required: true })
  getUsageSummary(
    @CurrentOrg() orgId: string,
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
  @ApiOperation({ summary: 'Self-service time-bucketed meter breakdown for the authenticated org.' })
  @ApiQuery({ name: 'meterSlug', required: true })
  @ApiQuery({ name: 'from', required: true })
  @ApiQuery({ name: 'to', required: true })
  @ApiQuery({ name: 'granularity', required: false, enum: ['day', 'hour'] })
  @ApiQuery({ name: 'groupBy', required: false })
  getUsageBreakdown(
    @CurrentOrg() orgId: string,
    @Query('meterSlug') meterSlug: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('granularity') granularity?: 'day' | 'hour',
    @Query('groupBy') groupBy?: string,
  ): Promise<MeterUsageBreakdownResponseDTO> {
    if (!meterSlug) throw new BadRequestException('meterSlug is required');
    return this.analytics.getMeterBreakdown(orgId, { meterSlug, from, to, granularity, groupBy });
  }
}
