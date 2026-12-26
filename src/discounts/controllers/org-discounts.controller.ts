import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { OrgDiscountStatusENUM, type OrgDiscountDTO, type PageResultDTO } from '@redbricksoftware/token-svc-sdk/types';
import { CurrentOrg } from '../../auth/decorators/current-org.decorator.js';
import { OrgApiKeyGuard } from '../../auth/guards/org-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { toOrgDiscountDTO } from '../dto/discounts.dto.js';
import { DiscountsService } from '../services/discounts.service.js';

@ApiTags('discounts')
@ApiSecurity('orgKey')
@UseGuards(OrgApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
@Controller('v1/discounts')
export class OrgDiscountsController {
  constructor(private readonly discounts: DiscountsService) {}

  @Get()
  @ApiOperation({ summary: 'List active discounts for the authenticated organization.' })
  async listOwn(@CurrentOrg() orgId: string): Promise<PageResultDTO<OrgDiscountDTO>> {
    const [rows, lifetime] = await Promise.all([
      this.discounts.listOrgDiscounts(orgId, { status: OrgDiscountStatusENUM.ACTIVE }),
      this.discounts.getLifetimeAppliedByDiscountId(orgId),
    ]);
    return {
      items: rows.map((r) => toOrgDiscountDTO(r, lifetime.get(r.id) ?? 0n)),
      nextCursor: null,
    };
  }
}
