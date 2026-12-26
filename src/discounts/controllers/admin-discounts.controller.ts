import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type {
  DiscountTemplateDTO,
  OrgDiscountApplicationDTO,
  OrgDiscountDTO,
  OrgDiscountStatusENUM,
  PageResultDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator.js';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { PermissionGuard } from '../../auth/guards/permission.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import {
  CreateDiscountTemplateDto,
  CreateOrgDiscountDto,
  RevokeOrgDiscountDto,
  toDiscountTemplateDTO,
  toOrgDiscountApplicationDTO,
  toOrgDiscountDTO,
  UpdateDiscountTemplateDto,
  UpdateOrgDiscountDto,
} from '../dto/discounts.dto.js';
import { DiscountsService } from '../services/discounts.service.js';

@ApiTags('admin · discounts')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, PermissionGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin')
export class AdminDiscountsController {
  constructor(private readonly discounts: DiscountsService) {}

  @Get('discounts')
  @RequirePermissions('plans:write')
  @ApiOperation({ summary: 'List reusable discount catalog templates.' })
  @ApiQuery({ name: 'isActive', required: false })
  async listTemplates(@Query('isActive') isActive?: string): Promise<PageResultDTO<DiscountTemplateDTO>> {
    const activeFilter = isActive === undefined ? undefined : isActive === 'true';
    const items = await this.discounts.listTemplates({ isActive: activeFilter });
    return { items: items.map(toDiscountTemplateDTO), nextCursor: null };
  }

  @Get('discounts/:id')
  @RequirePermissions('plans:write')
  @ApiOperation({ summary: 'Get a discount template by id.' })
  async getTemplate(@Param('id', new ParseUUIDPipe()) id: string): Promise<DiscountTemplateDTO> {
    return toDiscountTemplateDTO(await this.discounts.getTemplateById(id));
  }

  @Post('discounts')
  @RequirePermissions('plans:write')
  @ApiOperation({ summary: 'Create a reusable discount template.' })
  async createTemplate(@Body() dto: CreateDiscountTemplateDto): Promise<DiscountTemplateDTO> {
    return toDiscountTemplateDTO(await this.discounts.createTemplate(dto));
  }

  @Patch('discounts/:id')
  @RequirePermissions('plans:write')
  @ApiOperation({ summary: 'Update a reusable discount template.' })
  async updateTemplate(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateDiscountTemplateDto,
  ): Promise<DiscountTemplateDTO> {
    return toDiscountTemplateDTO(await this.discounts.updateTemplate(id, dto));
  }

  @Delete('discounts/:id')
  @RequirePermissions('plans:write')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a discount template (fails with 409 if active org discounts exist).' })
  async deleteTemplate(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.discounts.deleteTemplate(id);
  }

  @Get('organizations/:orgId/discounts')
  @RequirePermissions('billing:read')
  @ApiOperation({ summary: 'List discounts assigned to an organization.' })
  @ApiQuery({ name: 'status', required: false })
  async listOrgDiscounts(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Query('status') status?: OrgDiscountStatusENUM,
  ): Promise<PageResultDTO<OrgDiscountDTO>> {
    const [rows, lifetime] = await Promise.all([
      this.discounts.listOrgDiscounts(orgId, { status }),
      this.discounts.getLifetimeAppliedByDiscountId(orgId),
    ]);
    return {
      items: rows.map((r) => toOrgDiscountDTO(r, lifetime.get(r.id) ?? 0n)),
      nextCursor: null,
    };
  }

  @Post('organizations/:orgId/discounts')
  @RequirePermissions('plans:write')
  @ApiOperation({ summary: 'Assign a discount template or bespoke discount to an organization.' })
  async assignOrgDiscount(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: CreateOrgDiscountDto,
  ): Promise<OrgDiscountDTO> {
    const created = await this.discounts.assignOrgDiscount(orgId, dto);
    return toOrgDiscountDTO(created, 0n);
  }

  @Patch('organizations/:orgId/discounts/:discountId')
  @RequirePermissions('plans:write')
  @ApiOperation({ summary: 'Pause, resume, or update an org-assigned discount.' })
  async updateOrgDiscount(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('discountId', new ParseUUIDPipe()) discountId: string,
    @Body() dto: UpdateOrgDiscountDto,
  ): Promise<OrgDiscountDTO> {
    const updated = await this.discounts.updateOrgDiscount(orgId, discountId, dto);
    return toOrgDiscountDTO(updated);
  }

  @Post('organizations/:orgId/discounts/:discountId/revoke')
  @RequirePermissions('plans:write')
  @ApiOperation({ summary: 'Revoke an org-assigned discount.' })
  async revokeOrgDiscount(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('discountId', new ParseUUIDPipe()) discountId: string,
    @Body() dto: RevokeOrgDiscountDto,
  ): Promise<OrgDiscountDTO> {
    const revoked = await this.discounts.revokeOrgDiscount(orgId, discountId, { reason: dto?.reason });
    return toOrgDiscountDTO(revoked);
  }

  @Get('organizations/:orgId/discount-applications')
  @RequirePermissions('billing:read')
  @ApiOperation({ summary: 'List historical immutable discount application ledger rows for an organization.' })
  async listApplications(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
  ): Promise<PageResultDTO<OrgDiscountApplicationDTO>> {
    const rows = await this.discounts.listApplications(orgId);
    return { items: rows.map(toOrgDiscountApplicationDTO), nextCursor: null };
  }
}
