import { Body, Controller, HttpException, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import {
  MeterEventSourceENUM,
  type BatchMeterEventItemResultDTO,
  type BatchMeterEventResponseDTO,
  type MeterEventResponseDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { PostAdminMeterEventBatchDto, PostAdminMeterEventDto } from '../dto/meters.dto.js';
import { MeterEventsService } from '../services/meter-events.service.js';

@ApiTags('admin · meter events')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/meter-events')
export class AdminMeterEventsController {
  constructor(private readonly events: MeterEventsService) {}

  @Post()
  @ApiOperation({ summary: 'Submit a meter usage event on behalf of an org (e.g. manual pro-services hours, seats, outcomes).' })
  record(@Body() dto: PostAdminMeterEventDto): Promise<MeterEventResponseDTO> {
    const { orgId, billable, waivedReason, ...rest } = dto;
    return this.events.record(orgId, rest, {
      billable,
      waivedReason,
      defaultSource: MeterEventSourceENUM.MANUAL,
      allowPastSkew: true,
    });
  }

  @Post('batch')
  @ApiOperation({ summary: 'Submit a batch of up to 100 admin meter usage events.' })
  async recordBatch(@Body() dto: PostAdminMeterEventBatchDto): Promise<BatchMeterEventResponseDTO> {
    const results: BatchMeterEventItemResultDTO[] = [];
    let succeededCount = 0;
    let failedCount = 0;
    for (let index = 0; index < dto.events.length; index++) {
      try {
        const { orgId, billable, waivedReason, ...rest } = dto.events[index]!;
        const data = await this.events.record(orgId, rest, {
          billable,
          waivedReason,
          defaultSource: MeterEventSourceENUM.MANUAL,
          allowPastSkew: true,
        });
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
