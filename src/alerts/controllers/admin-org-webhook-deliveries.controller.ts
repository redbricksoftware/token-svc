import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import {
  WebhookDeliveryStatusENUM,
  WebhookEventTypeENUM,
  type PageResultDTO,
  type TestWebhookRequestDTO,
  type TestWebhookResponseDTO,
  type WebhookDeliveryRowDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { toWebhookDeliveryRowDTO, WebhookDeliveriesService } from '../services/webhook-deliveries.service.js';

export class TestWebhookDto implements TestWebhookRequestDTO {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  message?: string;
}

@ApiTags('admin · organizations')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/organizations/:orgId/webhooks')
export class AdminOrgWebhookDeliveriesController {
  constructor(private readonly deliveries: WebhookDeliveriesService) {}

  @Get('deliveries')
  @ApiOperation({ summary: 'List alert webhook deliveries for an org (cursor-paginated)' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'eventType', required: false, enum: WebhookEventTypeENUM })
  @ApiQuery({ name: 'status', required: false, enum: WebhookDeliveryStatusENUM })
  async listDeliveries(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
    @Query('eventType') eventType?: WebhookEventTypeENUM,
    @Query('status') status?: WebhookDeliveryStatusENUM,
  ): Promise<PageResultDTO<WebhookDeliveryRowDTO>> {
    const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
    const { items, nextCursor } = await this.deliveries.listForOrg(orgId, { limit, cursor, eventType, status });
    return { items: items.map(toWebhookDeliveryRowDTO), nextCursor };
  }

  @Post('deliveries/:deliveryId/replay')
  @HttpCode(200)
  @ApiOperation({ summary: 'Replay a previously logged webhook delivery with a fresh signature' })
  async replayDelivery(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('deliveryId', new ParseUUIDPipe()) deliveryId: string,
  ): Promise<WebhookDeliveryRowDTO> {
    return toWebhookDeliveryRowDTO(await this.deliveries.replay(orgId, deliveryId));
  }

  @Post('test')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send a signed webhook.test ping to the org alertWebhookUrl and log the delivery' })
  @ApiResponse({ status: 200 })
  async sendTest(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: TestWebhookDto,
  ): Promise<TestWebhookResponseDTO> {
    return this.deliveries.sendTestWebhook(orgId, dto.message);
  }
}
