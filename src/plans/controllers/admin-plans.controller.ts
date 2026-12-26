import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { PageResultDTO, PlanDTO } from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { PermissionGuard } from '../../auth/guards/permission.guard.js';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { CreatePlanDto, toPlanDTO, UpdatePlanDto } from '../dto/plans.dto.js';
import { PlansService } from '../services/plans.service.js';

@ApiTags('admin · plans')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, PermissionGuard, ApiKeyThrottlerGuard)
@RequirePermissions('plans:write')
@SkipThrottle({ org: true })
@Controller('v1/admin/plans')
export class AdminPlansController {
  constructor(private readonly plans: PlansService) {}

  @Get()
  @ApiOperation({ summary: 'List reusable billing plans and entitlement templates.' })
  async list(): Promise<PageResultDTO<PlanDTO>> {
    const items = await this.plans.listPlans();
    return { items: items.map(toPlanDTO), nextCursor: null };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single plan by id.' })
  async get(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlanDTO> {
    return toPlanDTO(await this.plans.getPlanById(id));
  }

  @Post()
  @ApiOperation({ summary: 'Create a reusable plan bundling credit defaults, fees, meter caps, and entitlements.' })
  async create(@Body() dto: CreatePlanDto): Promise<PlanDTO> {
    return toPlanDTO(await this.plans.createPlan(dto));
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a reusable plan.' })
  async update(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: UpdatePlanDto): Promise<PlanDTO> {
    return toPlanDTO(await this.plans.updatePlan(id, dto));
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a plan (fails with 409 if active org assignments exist).' })
  async remove(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.plans.deletePlan(id);
  }
}
