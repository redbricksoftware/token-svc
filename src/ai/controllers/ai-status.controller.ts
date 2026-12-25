import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { OrgOrAdminApiKeyGuard } from '../../auth/guards/org-or-admin-api-key.guard.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import { AiStatusDTO } from '../dto/ai.dto.js';
import { AiSettingsService } from '../services/ai-settings.service.js';

const AI_RPM = () => parsePositiveIntEnv('THROTTLE_AI_RPM', 20);

@ApiTags('ai')
@Controller('v1/ai')
@UseGuards(OrgOrAdminApiKeyGuard, ApiKeyThrottlerGuard)
@Throttle({ org: { ttl: 60_000, limit: AI_RPM }, admin: { ttl: 60_000, limit: AI_RPM } })
export class AiStatusController {
  constructor(private readonly settings: AiSettingsService) {}

  @Get('status')
  @ApiBearerAuth('orgKey')
  @ApiSecurity('adminKey')
  @ApiOperation({ summary: 'Return non-sensitive AI copilot status (returns enabled: false when unconfigured).' })
  @ApiOkResponse({ type: AiStatusDTO })
  getStatus(): Promise<AiStatusDTO> {
    return this.settings.getPublicStatus();
  }
}
