import { Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { OrgEncryptionKeyStatusDTO } from '@redbricksoftware/token-svc-sdk/types';
import { RequirePermissions } from '../auth/decorators/require-permissions.decorator.js';
import type { RequestWithApiAuth } from '../auth/guards/auth-context.helper.js';
import { OrgOrAdminApiKeyGuard } from '../auth/guards/org-or-admin-api-key.guard.js';
import { PermissionGuard } from '../auth/guards/permission.guard.js';
import { TenantCryptoService } from './tenant-crypto.service.js';

@ApiTags('organizations · encryption')
@ApiSecurity('orgKey')
@ApiSecurity('adminKey')
@UseGuards(OrgOrAdminApiKeyGuard, PermissionGuard)
@SkipThrottle({ admin: true })
@Controller('v1/organizations/:orgId/encryption-key')
export class OrgEncryptionKeyController {
  constructor(private readonly crypto: TenantCryptoService) {}

  @Get()
  @RequirePermissions('org:crypto:manage')
  @ApiOperation({ summary: 'Get per-tenant encryption key metadata (never returns key material)' })
  async getStatus(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Req() req: RequestWithApiAuth,
  ): Promise<OrgEncryptionKeyStatusDTO> {
    if (req.apiKey?.scope === 'org' && req.apiKey.scopeMode !== 'org_subtree' && req.orgId?.toLowerCase() !== orgId.toLowerCase()) {
      throw new ForbiddenException('Cannot access another org encryption key');
    }
    return this.crypto.getOrgKeyStatus(orgId);
  }

  @Post('rotate')
  @RequirePermissions('org:crypto:manage')
  @ApiOperation({ summary: 'Re-wrap the organization DEK under the active KEK' })
  async rotate(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Req() req: RequestWithApiAuth,
  ): Promise<OrgEncryptionKeyStatusDTO> {
    if (req.apiKey?.scope === 'org' && req.apiKey.scopeMode !== 'org_subtree' && req.orgId?.toLowerCase() !== orgId.toLowerCase()) {
      throw new ForbiddenException('Cannot rotate another org encryption key');
    }
    return this.crypto.rotateOrgKey(orgId);
  }
}
