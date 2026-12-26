import { BadRequestException, Controller, Get, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { PermissionGuard } from '../../auth/guards/permission.guard.js';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { serializeRun } from './admin-billing-export.controller.js';
import { BillingExportService, BILLING_EXPORT_STATUSES } from '../services/billing-export.service.js';

@ApiTags('admin · billing-exports')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, PermissionGuard, ApiKeyThrottlerGuard)
@RequirePermissions('billing:read')
@SkipThrottle({ org: true })
@Controller('v1/admin/billing-exports')
export class AdminBillingExportsController {
  constructor(private readonly svc: BillingExportService) {}

  @Get()
  @ApiOperation({ summary: 'List billing-export runs across all orgs (paginated)' })
  @ApiQuery({ name: 'status', required: false, enum: BILLING_EXPORT_STATUSES })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'orgId', required: false, format: 'uuid', description: 'Only the runs of this organization' })
  @ApiQuery({ name: 'limit', required: false })
  async list(@Query('status') status?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string, @Query('orgId', new ParseUUIDPipe({ optional: true })) orgId?: string) {
    // BILL-11: validate status before forwarding to service (belt-and-suspenders;
    // service also validates but this returns a user-facing 400 at the HTTP layer).
    if (status !== undefined && !BILLING_EXPORT_STATUSES.includes(status as 'pending' | 'delivered' | 'failed')) {
      throw new BadRequestException(`Invalid status '${status}'. Must be one of: ${BILLING_EXPORT_STATUSES.join(', ')}`);
    }

    const { items, nextCursor } = await this.svc.listAll({
      orgId,
      status,
      cursor,
      limit: limit !== undefined ? Number(limit) : undefined,
    });
    return { items: items.map(serializeRun), nextCursor };
  }
}
