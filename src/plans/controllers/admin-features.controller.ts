import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { PageResultDTO } from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import {
  CreateFeatureDefinitionDto,
  toFeatureDefinitionDTO,
  UpdateFeatureDefinitionDto,
  type FeatureDefinitionDTO,
} from '../dto/feature-definitions.dto.js';
import { FeatureDefinitionsService } from '../services/feature-definitions.service.js';

@ApiTags('admin · features')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/features')
export class AdminFeaturesController {
  constructor(private readonly features: FeatureDefinitionsService) {}

  @Get()
  @ApiOperation({ summary: 'List configured feature definitions.' })
  async list(): Promise<PageResultDTO<FeatureDefinitionDTO>> {
    const items = await this.features.listFeatures();
    return { items: items.map(toFeatureDefinitionDTO), nextCursor: null };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single feature definition by id.' })
  async get(@Param('id', new ParseUUIDPipe()) id: string): Promise<FeatureDefinitionDTO> {
    return toFeatureDefinitionDTO(await this.features.getFeatureById(id));
  }

  @Post()
  @ApiOperation({ summary: 'Create a reusable feature definition.' })
  async create(@Body() dto: CreateFeatureDefinitionDto): Promise<FeatureDefinitionDTO> {
    return toFeatureDefinitionDTO(await this.features.createFeature(dto));
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a feature definition.' })
  async update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateFeatureDefinitionDto,
  ): Promise<FeatureDefinitionDTO> {
    return toFeatureDefinitionDTO(await this.features.updateFeature(id, dto));
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a feature definition (fails with 409 if used by plans or active org overrides).' })
  async remove(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.features.deleteFeature(id);
  }
}
