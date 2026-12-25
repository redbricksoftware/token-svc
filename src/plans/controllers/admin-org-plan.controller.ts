import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Put, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { OrgEntitlementsSnapshotDTO, OrgPlanAssignmentDTO } from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { AssignOrgPlanDto, toOrgPlanAssignmentDTO } from '../dto/plans.dto.js';
import { PlansService } from '../services/plans.service.js';

@ApiTags('admin · org plans & entitlements')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/organizations/:orgId')
export class AdminOrgPlanController {
  constructor(private readonly plans: PlansService) {}

  @Get('plan')
  @ApiOperation({ summary: 'Get the active plan assignment for an organization (or null).' })
  async getPlan(@Param('orgId', new ParseUUIDPipe()) orgId: string): Promise<OrgPlanAssignmentDTO | null> {
    const assignment = await this.plans.getOrgPlan(orgId);
    return assignment ? toOrgPlanAssignmentDTO(assignment) : null;
  }

  @Put('plan')
  @ApiOperation({ summary: 'Assign or switch an organization plan and optionally materialize defaults.' })
  async assignPlan(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: AssignOrgPlanDto,
  ): Promise<OrgPlanAssignmentDTO> {
    return toOrgPlanAssignmentDTO(await this.plans.assignPlanToOrg(orgId, dto));
  }

  @Delete('plan')
  @HttpCode(204)
  @ApiOperation({ summary: 'Unassign the active plan from an organization.' })
  async unassignPlan(@Param('orgId', new ParseUUIDPipe()) orgId: string): Promise<void> {
    await this.plans.unassignPlanFromOrg(orgId);
  }

  @Get('entitlements')
  @ApiOperation({ summary: 'Resolve merged plan entitlements, live meter cap utilization, and credit verdict.' })
  getEntitlements(@Param('orgId', new ParseUUIDPipe()) orgId: string): Promise<OrgEntitlementsSnapshotDTO> {
    return this.plans.resolveOrgEntitlements(orgId);
  }
}
