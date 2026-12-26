import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type {
  MeterDTO,
  MeterRateCardDTO,
  PageResultDTO,
  SimulateMeterRateResponseDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { PermissionGuard } from '../../auth/guards/permission.guard.js';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import {
  CreateMeterDto,
  CreateMeterRateCardDto,
  SimulateMeterRateRequestDto,
  toMeterDTO,
  toMeterRateCardDTO,
  UpdateMeterDto,
} from '../dto/meters.dto.js';
import { MetersService } from '../services/meters.service.js';

@ApiTags('admin · meters')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, PermissionGuard, ApiKeyThrottlerGuard)
@RequirePermissions('catalog:write')
@SkipThrottle({ org: true })
@Controller('v1/admin/meters')
export class AdminMetersController {
  constructor(private readonly meters: MetersService) {}

  @Get()
  @ApiOperation({ summary: 'List all configured meters.' })
  async list(): Promise<PageResultDTO<MeterDTO>> {
    const rows = await this.meters.listMeters();
    return { items: rows.map(toMeterDTO), nextCursor: null };
  }

  @Post()
  @ApiOperation({ summary: 'Create a billable meter (SUM, COUNT, UNIQUE_COUNT, MAX, LAST, TIME_WEIGHTED).' })
  async create(@Body() dto: CreateMeterDto): Promise<MeterDTO> {
    return toMeterDTO(await this.meters.createMeter(dto));
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update meter display metadata or active status.' })
  async update(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: UpdateMeterDto): Promise<MeterDTO> {
    return toMeterDTO(await this.meters.updateMeter(id, dto));
  }

  @Get(':meterId/rate-cards')
  @ApiOperation({ summary: 'List rate cards for a meter.' })
  async listRateCards(@Param('meterId', new ParseUUIDPipe()) meterId: string): Promise<PageResultDTO<MeterRateCardDTO>> {
    const rows = await this.meters.listRateCards(meterId);
    return { items: rows.map(toMeterRateCardDTO), nextCursor: null };
  }

  @Post(':meterId/rate-cards')
  @ApiOperation({ summary: 'Create a DRAFT rate card (PER_UNIT, PACKAGE, GRADUATED, or VOLUME).' })
  async createRateCard(
    @Param('meterId', new ParseUUIDPipe()) meterId: string,
    @Body() dto: CreateMeterRateCardDto,
  ): Promise<MeterRateCardDTO> {
    return toMeterRateCardDTO(await this.meters.createRateCard(meterId, dto));
  }

  @Post('rate-cards/:id/publish')
  @ApiOperation({ summary: 'Publish a DRAFT meter rate card; retires any prior published card for the same meter/org scope.' })
  async publishRateCard(@Param('id', new ParseUUIDPipe()) id: string): Promise<MeterRateCardDTO> {
    return toMeterRateCardDTO(await this.meters.publishRateCard(id));
  }

  @Post('rate-cards/:id/retire')
  @ApiOperation({ summary: 'Retire a PUBLISHED meter rate card.' })
  async retireRateCard(@Param('id', new ParseUUIDPipe()) id: string): Promise<MeterRateCardDTO> {
    return toMeterRateCardDTO(await this.meters.retireRateCard(id));
  }

  @Post('rate-cards/:id/simulate')
  @ApiOperation({ summary: 'Simulate rated cost and credits for a sample quantity.' })
  simulateRateCard(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SimulateMeterRateRequestDto,
  ): Promise<SimulateMeterRateResponseDTO> {
    return this.meters.simulateRateCard(id, dto.quantity);
  }
}
