import { Body, Controller, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { MeterCapCheckResponseDTO } from '@redbricksoftware/token-svc-sdk/types';
import { CurrentOrg } from '../../auth/decorators/current-org.decorator.js';
import { OrgApiKeyGuard } from '../../auth/guards/org-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { MeterCapCheckRequestDto } from '../dto/meters.dto.js';
import { MeterCapService } from '../services/meter-cap.service.js';

@ApiTags('meter caps')
@ApiSecurity('orgKey')
@UseGuards(OrgApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
@Controller('v1/meters')
export class OrgMeterCapsController {
  constructor(private readonly caps: MeterCapService) {}

  @Post(':meterSlug/check')
  @HttpCode(200)
  @ApiOperation({ summary: 'Check soft/hard meter caps for the authenticated organization.' })
  check(
    @CurrentOrg() orgId: string,
    @Param('meterSlug') meterSlug: string,
    @Body() dto: MeterCapCheckRequestDto,
  ): Promise<MeterCapCheckResponseDTO> {
    return this.caps.check(orgId, meterSlug, dto);
  }
}
