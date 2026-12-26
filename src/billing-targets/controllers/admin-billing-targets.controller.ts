import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type {
  BillingSubmissionDTO,
  BillingSubmissionStatusENUM,
  BillingTargetDTO,
  PageResultDTO,
  PreviewBillingTargetResponseDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { PermissionGuard } from '../../auth/guards/permission.guard.js';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import {
  CreateBillingTargetDto,
  PreviewBillingTargetDto,
  TriggerBillingSubmissionDto,
  UpdateBillingTargetDto,
} from '../dto/billing-targets.dto.js';
import {
  BillingTargetsService,
  toBillingSubmissionDTO,
  toBillingTargetDTO,
} from '../services/billing-targets.service.js';

@ApiTags('admin · billing targets')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, PermissionGuard, ApiKeyThrottlerGuard)
@RequirePermissions('billing:submit')
@SkipThrottle({ org: true })
@Controller('v1/admin')
export class AdminBillingTargetsController {
  constructor(private readonly service: BillingTargetsService) {}

  @Get('billing-targets')
  @ApiOperation({ summary: 'List billing submission targets (secrets redacted).' })
  async listTargets(@Query('orgId') orgId?: string): Promise<PageResultDTO<BillingTargetDTO>> {
    const rows = await this.service.listTargets(orgId);
    return { items: rows.map(toBillingTargetDTO), nextCursor: null };
  }

  @Get('billing-targets/:id')
  @ApiOperation({ summary: 'Get a billing target by ID (secrets redacted).' })
  async getTarget(@Param('id', new ParseUUIDPipe()) id: string): Promise<BillingTargetDTO> {
    return toBillingTargetDTO(await this.service.getTargetById(id));
  }

  @Post('billing-targets')
  @ApiOperation({ summary: 'Create a CSV_TEMPLATE, HTTP_MAPPED, or STRIPE billing submission target.' })
  async createTarget(@Body() dto: CreateBillingTargetDto): Promise<BillingTargetDTO> {
    return toBillingTargetDTO(await this.service.createTarget(dto));
  }

  @Patch('billing-targets/:id')
  @ApiOperation({ summary: 'Update a billing target (preserves existing secrets when omitted).' })
  async updateTarget(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateBillingTargetDto,
  ): Promise<BillingTargetDTO> {
    return toBillingTargetDTO(await this.service.updateTarget(id, dto));
  }

  @Delete('billing-targets/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a billing target.' })
  async deleteTarget(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.service.deleteTarget(id);
  }

  @Post('billing-targets/:id/preview')
  @HttpCode(200)
  @ApiOperation({ summary: 'Dry-run preview rendered CSV, mapped JSON, or Stripe requests.' })
  preview(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: PreviewBillingTargetDto,
  ): Promise<PreviewBillingTargetResponseDTO> {
    return this.service.preview(id, dto);
  }

  @Post('billing-targets/:id/submit')
  @HttpCode(200)
  @ApiOperation({ summary: 'Submit rated period summary to the target and record submission status.' })
  async submit(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: TriggerBillingSubmissionDto,
  ): Promise<BillingSubmissionDTO> {
    return toBillingSubmissionDTO(await this.service.submit(id, dto));
  }

  @Get('billing-submissions')
  @ApiOperation({ summary: 'List billing submission history.' })
  async listSubmissions(
    @Query('targetId') targetId?: string,
    @Query('orgId') orgId?: string,
    @Query('status') status?: BillingSubmissionStatusENUM,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ): Promise<PageResultDTO<BillingSubmissionDTO>> {
    const limit = limitRaw ? Number(limitRaw) : undefined;
    const page = await this.service.listSubmissions({ targetId, orgId, status, limit, cursor });
    return { items: page.items.map(toBillingSubmissionDTO), nextCursor: page.nextCursor };
  }

  @Get('billing-submissions/:id/csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @ApiOperation({ summary: 'Download rendered CSV output for a submission.' })
  getSubmissionCsv(@Param('id', new ParseUUIDPipe()) id: string): Promise<string> {
    return this.service.getSubmissionCsv(id);
  }

  @Post('billing-submissions/:id/replay')
  @HttpCode(200)
  @ApiOperation({ summary: 'Replay a previous or failed billing submission.' })
  async replaySubmission(@Param('id', new ParseUUIDPipe()) id: string): Promise<BillingSubmissionDTO> {
    return toBillingSubmissionDTO(await this.service.replaySubmission(id));
  }
}
