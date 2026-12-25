import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { CrossOrgRatingSummaryDTO } from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { MeterAnalyticsService } from '../services/meter-analytics.service.js';

@ApiTags('admin · rating')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/rating')
export class AdminCrossOrgRatingController {
  constructor(private readonly analytics: MeterAnalyticsService) {}

  @Get('cross-org-summary')
  @ApiOperation({ summary: 'Cross-org rated revenue summary (LLM + meters + base/flat fees) for a period.' })
  @ApiQuery({ name: 'from', required: true })
  @ApiQuery({ name: 'to', required: true })
  @ApiQuery({ name: 'onlyActive', required: false })
  getCrossOrgSummary(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('onlyActive') onlyActiveRaw?: string,
  ): Promise<CrossOrgRatingSummaryDTO> {
    const fromDate = new Date(from);
    const toDate = new Date(to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate >= toDate) {
      throw new BadRequestException('from and to must be valid ISO-8601 dates with from < to');
    }
    const onlyActive = onlyActiveRaw === undefined ? true : onlyActiveRaw !== 'false';
    return this.analytics.getCrossOrgRatingSummary(fromDate, toDate, { onlyActive });
  }
}
