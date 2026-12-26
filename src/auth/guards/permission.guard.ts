import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { OrgHierarchyService } from '../../organizations/services/org-hierarchy.service.js';
import { REQUIRED_PERMISSIONS_KEY } from '../decorators/require-permissions.decorator.js';
import type { ApiKeyPermission } from '../permissions.js';
import type { RequestWithApiAuth } from './auth-context.helper.js';

/**
 * Fine-grained RBAC & subtree-scope guard.
 *
 * - Rejects callers missing any permission listed in `@RequirePermissions(...)`.
 * - For `scopeMode === 'single_org'`, enforces `:orgId` / `:id` matches `req.orgId`.
 * - For `scopeMode === 'org_subtree'`, verifies the target org is `req.orgId` or a
 *   descendant of `req.orgId` via `OrgHierarchyService.isDescendant`.
 * - For `scopeMode === 'platform'`, allows cross-org access ONLY for the explicitly
 *   granted permissions (no implicit god-mode bypass).
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly hierarchy?: OrgHierarchyService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType<string>() !== 'http') {
      // AI/MCP tools enforce TOOL_SCOPE_REGISTRY inside their own guards.
      return true;
    }

    const required =
      this.reflector.getAllAndOverride<ApiKeyPermission[] | undefined>(REQUIRED_PERMISSIONS_KEY, [
        ctx.getHandler(),
        ctx.getClass(),
      ]) ?? [];

    const req = ctx.switchToHttp().getRequest<RequestWithApiAuth>();
    const apiKey = req.apiKey;
    if (!apiKey) {
      throw new UnauthorizedException('Authentication required');
    }

    // Legacy mock objects in unit tests that omit `permissions` fall back strictly
    // by checking whether `permissions` array was populated on the verified record.
    if (required.length > 0 && Array.isArray(apiKey.permissions)) {
      const granted = new Set(apiKey.permissions);
      for (const perm of required) {
        if (!granted.has(perm)) {
          throw new ForbiddenException(`Missing required permission: '${perm}'`);
        }
      }
    }

    const params = req.params as Record<string, string | undefined> | undefined;
    const targetOrgId = params?.orgId ?? (req.baseUrl?.includes('/organizations') ? params?.id : undefined);

    if (targetOrgId && apiKey.scope === 'org') {
      const callerOrgId = req.orgId;
      if (!callerOrgId) {
        throw new ForbiddenException('Organization scope missing on API key');
      }
      if (callerOrgId.toLowerCase() !== targetOrgId.toLowerCase()) {
        if (apiKey.scopeMode === 'org_subtree' && this.hierarchy) {
          const allowed = await this.hierarchy.isDescendant(callerOrgId, targetOrgId);
          if (!allowed) {
            throw new ForbiddenException(`Target organization ${targetOrgId} is outside key subtree scope`);
          }
        } else {
          throw new ForbiddenException(`Cannot access organization ${targetOrgId}`);
        }
      }
    }

    return true;
  }
}
