import { BadRequestException, Body, Controller, Get, HttpException, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type {
  BatchUsageItemResultDTO,
  BatchUsageResponseDTO,
  DailyUsageRollupResponseDTO,
  UsageBreakdownResponseDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { centsToUsdString } from '../../shared/money.helpers.js';
import { PostAdminUsageDto } from '../dto/post-admin-usage.dto.js';
import { PostAdminUsageBatchDto } from '../dto/post-usage-batch.dto.js';
import { UsageByMetadataQueryDto, UsageByMetadataResponseDto } from '../dto/usage-by-metadata.dto.js';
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

  @Post('batch')
  @ApiOperation({ summary: 'Record a batch of up to 100 usage events on behalf of orgs (admin-auth).' })
  @ApiResponse({ status: 201 })
  async postBatch(@Body() dto: PostAdminUsageBatchDto): Promise<BatchUsageResponseDTO> {
    const results: BatchUsageItemResultDTO[] = [];
    let succeededCount = 0;
    let failedCount = 0;
    for (let index = 0; index < dto.events.length; index++) {
      const item = dto.events[index];
      try {
        const data = await this.post(item);
        results.push({ index, ok: true, data: data as unknown as Extract<BatchUsageItemResultDTO, { ok: true }>['data'] });
        succeededCount++;
      } catch (err) {
        const status = err instanceof HttpException ? err.getStatus() : 500;
        const resp = err instanceof HttpException ? err.getResponse() : null;
        const message =
          typeof resp === 'string'
            ? resp
            : typeof resp === 'object' && resp !== null && 'message' in resp
              ? Array.isArray((resp as { message: unknown }).message)
                ? (resp as { message: string[] }).message.join('; ')
                : String((resp as { message: unknown }).message)
              : err instanceof Error
                ? err.message
                : 'Internal server error';
        const code =
          typeof resp === 'object' && resp !== null && 'code' in resp && typeof (resp as { code: unknown }).code === 'string'
            ? (resp as { code: string }).code
            : `HTTP_${status}`;
        results.push({ index, ok: false, status, code, message });
        failedCount++;
      }
    }
    return { succeededCount, failedCount, results };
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

  @Get(':orgId/by-metadata')
  @ApiOperation({ summary: 'Usage grouped by the value under a metadata key: the largest groups, and totals over all of them' })
  @ApiOkResponse({ type: UsageByMetadataResponseDto })
  async getByMetadata(@Param('orgId', new ParseUUIDPipe()) orgId: string, @Query() query: UsageByMetadataQueryDto): Promise<UsageByMetadataResponseDto> {
    this.validateDateRange(query.from, query.to);
    return this.aggregation.getByMetadata(orgId, query);
  }

  @Get(':orgId/breakdown')
  @ApiOperation({ summary: 'Cost breakdown by VENDOR or MODEL (supports hierarchy rollup via includeDescendants=true)' })
  @ApiQuery({ name: 'from', required: true, type: String, description: 'ISO-8601 lower bound (inclusive)' })
  @ApiQuery({ name: 'to', required: true, type: String, description: 'ISO-8601 upper bound (exclusive)' })
  @ApiQuery({ name: 'by', required: true, enum: ['VENDOR', 'MODEL'] })
  @ApiQuery({ name: 'includeDescendants', required: false, type: Boolean })
  @ApiQuery({ name: 'groupBy', required: false, enum: ['model', 'org', 'cost_center', 'erp_entity'] })
  async getBreakdown(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('by') by: 'VENDOR' | 'MODEL',
    @Query('includeDescendants') includeDescendantsRaw?: string,
    @Query('groupBy') groupBy?: 'model' | 'org' | 'cost_center' | 'erp_entity',
  ): Promise<UsageBreakdownResponseDTO> {
    if (by !== 'VENDOR' && by !== 'MODEL') {
      throw new BadRequestException(`by must be one of VENDOR, MODEL`);
    }
    this.validateDateRange(from, to);
    const includeDescendants = includeDescendantsRaw === 'true' || includeDescendantsRaw === '1';
    if (!includeDescendants && !groupBy) {
      return this.aggregation.getBreakdownByDimension(orgId, from, to, by);
    }
    return this.aggregation.getBreakdownByDimension(orgId, from, to, by, { includeDescendants, groupBy });
  }
}
