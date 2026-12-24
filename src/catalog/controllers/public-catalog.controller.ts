import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { OrgOrAdminApiKeyGuard } from '../../auth/guards/org-or-admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { serializeLlm, serializeModelWithPrice } from '../serialize.js';
import { CatalogService } from '../services/catalog.service.js';

@ApiTags('catalog')
@ApiSecurity('orgKey')
@ApiSecurity('adminKey')
@UseGuards(OrgOrAdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
@Controller('v1/catalog')
export class PublicCatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get('llms')
  @ApiOperation({ summary: 'List LLM providers' })
  async llms() {
    const { items, nextCursor } = await this.catalog.listLlms();
    return { items: items.map(serializeLlm), nextCursor };
  }

  @Get('models')
  @ApiOperation({ summary: 'List models with current pricing, of one LLM or of all' })
  @ApiQuery({ name: 'llm', required: false, description: 'LLM slug. Without it the models of all LLMs are listed, by LLM slug and model slug.' })
  async models(@Query('llm') llm?: string) {
    // An empty filter is a mistake of the caller, not a request for everything.
    if (llm === '') throw new BadRequestException('llm query param must not be empty');
    const { items, nextCursor } = llm === undefined ? await this.catalog.listModels() : await this.catalog.listModelsByLlmSlug(llm);
    return { items: items.map(serializeModelWithPrice), nextCursor };
  }

  @Get('models/capabilities')
  @ApiOperation({ summary: 'Resolve capability flags for a specific model' })
  @ApiQuery({ name: 'provider', required: true })
  @ApiQuery({ name: 'modelSlug', required: true })
  async modelCapabilities(@Query('provider') provider: string, @Query('modelSlug') modelSlug: string) {
    // TOKSVC-BUG-021: required query params are
    // documentation-only via @ApiQuery, so a request omitting either would
    // otherwise reach a `where: { slug: undefined }` TypeORM lookup.
    if (!provider) throw new BadRequestException('provider query param is required');
    if (!modelSlug) throw new BadRequestException('modelSlug query param is required');
    return this.catalog.resolveModelCapabilities(provider, modelSlug);
  }
}
