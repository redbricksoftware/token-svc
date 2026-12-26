import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { PermissionGuard } from '../../auth/guards/permission.guard.js';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { CreateLlmDto } from '../dto/create-llm.dto.js';
import { CreateModelDto } from '../dto/create-model.dto.js';
import { SetPriceDto } from '../dto/set-price.dto.js';
import { UpdateModelCapabilitiesDto } from '../dto/update-model-capabilities.dto.js';
import { serializeLlm, serializeModelPrice, serializeModelWithPrice } from '../serialize.js';
import { CatalogService, ZERO_CAPS, type ModelCapabilityInput } from '../services/catalog.service.js';

@ApiTags('admin · catalog')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, PermissionGuard, ApiKeyThrottlerGuard)
@RequirePermissions('catalog:write')
@SkipThrottle({ org: true })
@Controller('v1/admin/catalog')
export class AdminCatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Post('llms')
  @ApiOperation({ summary: 'Create LLM provider' })
  async createLlm(@Body() dto: CreateLlmDto) {
    const llm = await this.catalog.createLlm(dto.slug, dto.displayName);
    return serializeLlm(llm);
  }

  @Post('models')
  @ApiOperation({ summary: 'Create model' })
  async createModel(@Body() dto: CreateModelDto) {
    // Capability fields are individually optional on the DTO; merge with
    // ZERO_CAPS so a partial submission doesn't leave unspecified
    // capabilities as `undefined`.
    const caps: ModelCapabilityInput = {
      maxContextTokens: dto.maxContextTokens ?? ZERO_CAPS.maxContextTokens,
      supportsToolCalling: dto.supportsToolCalling ?? ZERO_CAPS.supportsToolCalling,
      supportsStructuredOutput: dto.supportsStructuredOutput ?? ZERO_CAPS.supportsStructuredOutput,
      supportsStreaming: dto.supportsStreaming ?? ZERO_CAPS.supportsStreaming,
      supportsVision: dto.supportsVision ?? ZERO_CAPS.supportsVision,
    };
    const model = await this.catalog.createModel(dto.llmSlug, dto.slug, dto.displayName, caps);
    return serializeModelWithPrice(model);
  }

  @Patch('models/capabilities')
  @ApiOperation({ summary: "Update a model's declared capabilities (full-set — all 5 fields required, no partial patch)" })
  @ApiQuery({ name: 'provider', required: true })
  @ApiQuery({ name: 'modelSlug', required: true })
  async updateModelCapabilities(@Query('provider') provider: string, @Query('modelSlug') modelSlug: string, @Body() dto: UpdateModelCapabilitiesDto) {
    // Same TOKSVC-BUG-021 guard as public-catalog.controller.ts's modelCapabilities
    // route — required query params are documentation-only via @ApiQuery.
    if (!provider) throw new BadRequestException('provider query param is required');
    if (!modelSlug) throw new BadRequestException('modelSlug query param is required');
    return this.catalog.updateModelCapabilities(provider, modelSlug, dto);
  }

  @Get('models/:id/prices')
  @ApiOperation({ summary: 'List price history for a model (newest first)' })
  async modelPriceHistory(@Param('id', new ParseUUIDPipe()) modelId: string) {
    const { items, nextCursor } = await this.catalog.listPriceHistory(modelId);
    return { items: items.map(serializeModelPrice), nextCursor };
  }

  @Post('models/:id/prices')
  @ApiOperation({ summary: 'Set current price (closes prior price row)' })
  async setPrice(@Param('id', new ParseUUIDPipe()) modelId: string, @Body() dto: SetPriceDto) {
    const price = await this.catalog.setCurrentPrice(modelId, {
      input: BigInt(dto.inputMicroCentsPerToken),
      output: BigInt(dto.outputMicroCentsPerToken),
      cw: BigInt(dto.cacheWriteMicroCentsPerToken),
      cr: BigInt(dto.cacheReadMicroCentsPerToken),
      audioSec: dto.audioSecondMicroCents != null ? BigInt(dto.audioSecondMicroCents) : 0n,
      char: dto.charMicroCents != null ? BigInt(dto.charMicroCents) : 0n,
    });
    return serializeModelPrice(price);
  }
}
