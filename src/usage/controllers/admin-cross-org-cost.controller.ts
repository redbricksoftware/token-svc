import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { CrossOrgCostSummaryDto } from '../dto/cross-org-cost-summary.dto.js';
import { CrossOrgCostSummaryService } from '../services/cross-org-cost-summary.service.js';

@ApiTags('admin · cost')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/cost')
export class AdminCrossOrgCostController {
  constructor(private readonly summary: CrossOrgCostSummaryService) {}

  /**
   * What every org spent in the 24 hours and in the 7 days before `asOf`.
   *
   * Returns {items, nextCursor, asOf}. Pass nextCursor as `cursor` to fetch the
   * next page. Default page size is 100, max 500.
   */
  @Get('cross-org-summary')
  @ApiOperation({ summary: 'Spend per org in the last 24 hours and 7 days, paginated' })
  @ApiQuery({ name: 'asOf', required: false, type: String, description: 'ISO-8601 snapshot time; defaults to now' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Page size (default 100, max 500)' })
  @ApiQuery({ name: 'cursor', required: false, type: String, description: 'Opaque cursor from previous response nextCursor' })
  @ApiOkResponse({ type: CrossOrgCostSummaryDto })
  async getSummary(@Query('asOf') asOf?: string, @Query('limit') limitStr?: string, @Query('cursor') cursor?: string): Promise<CrossOrgCostSummaryDto> {
    const at = asOf ? new Date(asOf) : new Date();
    if (Number.isNaN(at.getTime())) throw new BadRequestException('asOf must be ISO-8601');

    let limit: number | undefined;
    if (limitStr != null) {
      const parsed = Number(limitStr);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new BadRequestException('limit must be a positive integer');
      }
      limit = parsed;
    }

    return this.summary.build(at, limit, cursor);
  }
}
