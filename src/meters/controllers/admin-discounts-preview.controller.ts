import { BadRequestException, Body, Controller, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { OrgPeriodRatingSummaryDTO } from '@redbricksoftware/token-svc-sdk/types';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator.js';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { PermissionGuard } from '../../auth/guards/permission.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { PreviewOrgDiscountsRequestDto } from '../../discounts/dto/discounts.dto.js';
import { DiscountsService } from '../../discounts/services/discounts.service.js';
import { MeterAggregationService } from '../services/meter-aggregation.service.js';

@ApiTags('admin · discounts')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, PermissionGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/organizations/:orgId/discounts')
export class AdminDiscountsPreviewController {
  constructor(
    private readonly discounts: DiscountsService,
    private readonly agg: MeterAggregationService,
  ) {}

  @Post('preview')
  @RequirePermissions('billing:read')
  @ApiOperation({ summary: 'Preview gross-to-net rated summary with candidate discounts.' })
  async previewOrgDiscounts(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: PreviewOrgDiscountsRequestDto,
  ): Promise<OrgPeriodRatingSummaryDTO> {
    const from = new Date(dto.from);
    const to = new Date(dto.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
      throw new BadRequestException('from and to must be valid ISO-8601 dates with from < to');
    }
    const candidates = dto.candidateDiscounts
      ? await Promise.all(
          dto.candidateDiscounts.map((c, idx) => this.discounts.resolveCandidateInputToRule(c, idx)),
        )
      : undefined;
    return this.agg.buildOrgPeriodSummary(orgId, from, to, {
      overrideDiscounts: candidates,
    });
  }
}
