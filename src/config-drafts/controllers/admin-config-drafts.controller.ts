import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import {
  ApplyConfigDraftDto,
  ConfigDraftKindENUM,
  ConfigDraftStatusENUM,
  CreateConfigDraftDto,
  SimulateConfigDraftDto,
  toConfigDraftDTO,
  UpdateConfigDraftDto,
} from '../dto/config-drafts.dto.js';
import { ConfigDraftSimulatorService } from '../services/config-draft-simulator.service.js';
import { ConfigDraftsService } from '../services/config-drafts.service.js';

interface AdminReqLike {
  apiKeyId?: string;
}

@ApiTags('admin-config-drafts')
@Controller('v1/admin/config-drafts')
@UseGuards(AdminApiKeyGuard)
export class AdminConfigDraftsController {
  constructor(
    private readonly drafts: ConfigDraftsService,
    private readonly simulator: ConfigDraftSimulatorService,
  ) {}

  @Get()
  async list(
    @Query('status') status?: ConfigDraftStatusENUM,
    @Query('kind') kind?: ConfigDraftKindENUM,
    @Query('orgId') orgId?: string,
    @Query('limit') limit?: string,
  ) {
    const items = await this.drafts.listDrafts({
      status,
      kind,
      orgId,
      limit: limit ? Number(limit) : undefined,
    });
    return { items: items.map(toConfigDraftDTO), nextCursor: null };
  }

  @Post()
  async create(@Body() dto: CreateConfigDraftDto, @Req() req: AdminReqLike) {
    const created = await this.drafts.createDraft(dto, req.apiKeyId ?? null);
    return toConfigDraftDTO(created);
  }

  @Get(':id')
  async get(@Param('id') id: string) {
    const draft = await this.drafts.getDraftById(id);
    const diff = await this.drafts.computeDiff(draft);
    return { draft: toConfigDraftDTO(draft), diff };
  }

  @Patch(':id')
  async update(@Param('id') id: string, @Body() dto: UpdateConfigDraftDto, @Req() req: AdminReqLike) {
    const updated = await this.drafts.updateDraft(id, dto, req.apiKeyId ?? null);
    return toConfigDraftDTO(updated);
  }

  @Post(':id/simulate')
  async simulate(@Param('id') id: string, @Body() dto: SimulateConfigDraftDto) {
    const draft = await this.drafts.getDraftById(id);
    return this.simulator.simulate(draft, dto);
  }

  @Post(':id/apply')
  async apply(@Param('id') id: string, @Body() dto: ApplyConfigDraftDto, @Req() req: AdminReqLike) {
    return this.drafts.applyDraft(id, req.apiKeyId ?? 'admin', {
      expectedRevision: dto.expectedRevision,
      dryRun: dto.dryRun,
    });
  }

  @Post(':id/discard')
  async discard(@Param('id') id: string, @Req() req: AdminReqLike) {
    const discarded = await this.drafts.discardDraft(id, req.apiKeyId ?? null);
    return toConfigDraftDTO(discarded);
  }
}
