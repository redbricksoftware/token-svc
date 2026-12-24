import { Body, Controller, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { CreditEstimateRequestDTO } from '../../dto/creditEstimate.dto.js';
import type { CreditEstimateDTO } from '@redbricksoftware/token-svc-sdk/types';
import { OrgOrAdminApiKeyGuard } from '../../auth/guards/org-or-admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { CreditEstimateService } from '../services/credit-estimate.service.js';

@ApiTags('credit · estimate')
@ApiSecurity('orgKey')
@ApiSecurity('adminKey')
@UseGuards(OrgOrAdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
@Controller('v1/organizations/:orgId/credit')
export class OrgCreditEstimateController {
  constructor(private readonly estimator: CreditEstimateService) {}

  @Post('estimate')
  @HttpCode(200)
  @ApiOperation({ summary: 'Estimate credit cost for a planned LLM call using the active catalog price and credit peg.' })
  @ApiResponse({ status: 200 })
  estimate(@Param('orgId', new ParseUUIDPipe()) _orgId: string, @Body() body: CreditEstimateRequestDTO): Promise<CreditEstimateDTO> {
    return this.estimator.estimate(body);
  }
}
