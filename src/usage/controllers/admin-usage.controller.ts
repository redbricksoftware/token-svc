import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { DailyUsageRollupResponseDTO, UsageBreakdownResponseDTO } from '@redbricksoftware/token-svc-shared-dto/token-svc/costSummary.dto';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { centsToUsdString } from '../../shared/money.helpers.js';
import { PostAdminUsageDto } from '../dto/post-admin-usage.dto.js';
import { UsageAggregationService } from '../services/usage-aggregation.service.js';
import { UsageService } from '../services/usage.service.js';

@ApiTags('admin · usage')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/usage')
export class AdminUsageController {
  constructor(
    private readonly usage: UsageService,
    private readonly aggregation: UsageAggregationService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Record a usage event on behalf of an org (admin-auth, body orgId).' })
  @ApiResponse({ status: 201 })
  async post(@Body() dto: PostAdminUsageDto) {
    const { orgId, billable, waivedReason, creditReservationId, ...rest } = dto;
    const { event, replayed, skipped, creditHoldStatus } = await this.usage.record(orgId, rest, { billable, waivedReason }, { creditReservationId });
    if (!event) {
      return { id: null, replayed, skipped: skipped ?? false, costCents: '0', costUsd: '$0.00', creditHoldStatus: creditHoldStatus ?? null };
    }
    return {
      id: event.id,
      replayed,
      costCents: event.costCents?.toString() ?? null,
      costUsd: event.costCents === null ? null : centsToUsdString(event.costCents),
      creditsChargedMicro: event.creditsChargedMicro.toString(),
      creditHoldStatus: creditHoldStatus ?? null,
    };
  }

  private validateDateRange(from: string, to: string): void {
    const fromDate = new Date(from);
    if (Number.isNaN(fromDate.getTime())) throw new BadRequestException(`from must be ISO-8601 (got '${from}')`);
    const toDate = new Date(to);
    if (Number.isNaN(toDate.getTime())) throw new BadRequestException(`to must be ISO-8601 (got '${to}')`);
    if (fromDate >= toDate) throw new BadRequestException(`from must be before to (got from='${from}', to='${to}')`);
  }

  @Get(':orgId/rollups')
  @ApiOperation({ summary: 'Daily usage rollups (per-day GROUP BY)' })
  @ApiQuery({ name: 'from', required: true, type: String, description: 'ISO-8601 lower bound (inclusive)' })
  @ApiQuery({ name: 'to', required: true, type: String, description: 'ISO-8601 upper bound (exclusive)' })
  @ApiQuery({ name: 'granularity', required: false, enum: ['day'], description: "Only 'day' supported" })
  async getRollups(@Param('orgId', new ParseUUIDPipe()) orgId: string, @Query('from') from: string, @Query('to') to: string, @Query('granularity') granularity?: string): Promise<DailyUsageRollupResponseDTO> {
    if (granularity != null && granularity !== 'day') {
      throw new BadRequestException(`granularity must be 'day' (got '${granularity}')`);
    }
    this.validateDateRange(from, to);
    return this.aggregation.getDailyRollups(orgId, from, to);
  }

  @Get(':orgId/breakdown')
  @ApiOperation({ summary: 'Cost breakdown by VENDOR or MODEL' })
  @ApiQuery({ name: 'from', required: true, type: String, description: 'ISO-8601 lower bound (inclusive)' })
  @ApiQuery({ name: 'to', required: true, type: String, description: 'ISO-8601 upper bound (exclusive)' })
  @ApiQuery({ name: 'by', required: true, enum: ['VENDOR', 'MODEL'] })
  async getBreakdown(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('by') by: 'VENDOR' | 'MODEL',
  ): Promise<UsageBreakdownResponseDTO> {
    if (by !== 'VENDOR' && by !== 'MODEL') {
      throw new BadRequestException(`by must be one of VENDOR, MODEL`);
    }
    this.validateDateRange(from, to);
    return this.aggregation.getBreakdownByDimension(orgId, from, to, by);
  }
}
