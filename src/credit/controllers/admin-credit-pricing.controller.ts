import { Body, Controller, Get, NotFoundException, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { CreditPricingService } from '../services/credit-pricing.service.js';
import { SetPegDTO } from '../dto/set-peg.dto.js';

@ApiTags('admin · credit pricing')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/credit')
export class AdminCreditPricingController {
  constructor(private readonly pricing: CreditPricingService) {}

  @Post('peg')
  @ApiOperation({ summary: 'Set a new effective-dated credit peg (append-only — never updates an existing row).' })
  async setPeg(@Body() dto: SetPegDTO) {
    const row = await this.pricing.setPeg(BigInt(dto.creditValueMicroCents), new Date(dto.effectiveFrom), dto.createdBy ?? 'admin');
    return { ...row, creditValueMicroCents: row.creditValueMicroCents.toString() };
  }

  @Get('peg')
  @ApiOperation({ summary: 'Currently-effective credit peg. 404 when none has been set yet.' })
  async getPeg(): Promise<{ creditValueMicroCents: string }> {
    const value = await this.pricing.currentOrNull();
    if (value === null) throw new NotFoundException('no credit peg configured — set one via POST /v1/admin/credit/peg');
    return { creditValueMicroCents: value.toString() };
  }
}
