import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import {
  CreditRateCardStatusENUM,
  type CreditRateCardDTO,
  type PageResultDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { OrgOrAdminApiKeyGuard } from '../../auth/guards/org-or-admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { toCreditRateCardDTO } from '../dto/credit-rate-card.dto.js';
import { CreditRateCardService } from '../services/credit-rate-card.service.js';

@ApiTags('credit · rate cards')
@ApiSecurity('orgKey')
@ApiSecurity('adminKey')
@UseGuards(OrgOrAdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
@Controller('v1/credit/rate-cards')
export class PublicCreditRateCardController {
  constructor(private readonly rateCards: CreditRateCardService) {}

  @Get()
  @ApiOperation({ summary: 'List currently published token-to-credit rate cards.' })
  @ApiResponse({ status: 200 })
  async listPublished(): Promise<PageResultDTO<CreditRateCardDTO>> {
    const rows = await this.rateCards.list({ status: CreditRateCardStatusENUM.PUBLISHED });
    return { items: rows.map(toCreditRateCardDTO), nextCursor: null };
  }
}
