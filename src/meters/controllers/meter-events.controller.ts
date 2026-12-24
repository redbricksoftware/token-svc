import { Body, Controller, HttpException, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import {
  MeterEventSourceENUM,
  type BatchMeterEventItemResultDTO,
  type BatchMeterEventResponseDTO,
  type MeterEventResponseDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { CurrentOrg } from '../../auth/decorators/current-org.decorator.js';
import { OrgApiKeyGuard } from '../../auth/guards/org-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { PostMeterEventBatchDto, PostMeterEventDto } from '../dto/meters.dto.js';
import { MeterEventsService } from '../services/meter-events.service.js';

@ApiTags('meter events')
@ApiSecurity('orgKey')
@UseGuards(OrgApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
@Controller('v1/meter-events')
export class MeterEventsController {
  constructor(private readonly events: MeterEventsService) {}

  @Post()
  @ApiOperation({ summary: 'Submit a meter usage event (supports fractional quantities, seats, outcomes, compute, storage, API calls).' })
  record(@CurrentOrg() orgId: string, @Body() dto: PostMeterEventDto): Promise<MeterEventResponseDTO> {
    return this.events.record(orgId, dto, { defaultSource: MeterEventSourceENUM.API });
  }

  @Post('batch')
  @ApiOperation({ summary: 'Submit a batch of up to 100 meter usage events.' })
  async recordBatch(@CurrentOrg() orgId: string, @Body() dto: PostMeterEventBatchDto): Promise<BatchMeterEventResponseDTO> {
    const results: BatchMeterEventItemResultDTO[] = [];
    let succeededCount = 0;
    let failedCount = 0;
    for (let index = 0; index < dto.events.length; index++) {
      try {
        const data = await this.events.record(orgId, dto.events[index]!, { defaultSource: MeterEventSourceENUM.API });
        results.push({ index, ok: true, data });
        succeededCount++;
      } catch (err) {
        const status = err instanceof HttpException ? err.getStatus() : 500;
        const message = err instanceof Error ? err.message : 'Internal server error';
        results.push({ index, ok: false, status, code: `HTTP_${status}`, message });
        failedCount++;
      }
    }
    return { succeededCount, failedCount, results };
  }
}
