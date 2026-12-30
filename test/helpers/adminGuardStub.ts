import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { ApiKeyClassENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { RequestWithApiAuth } from '../../src/auth/guards/auth-context.helper.js';
import { defaultPermissionsForKeyClass, defaultScopeModeForKeyClass } from '../../src/auth/permissions.js';

/**
 * Stands in for AdminApiKeyGuard where the key itself is not under test. Like the real guard it leaves
 * a verified admin key on the request, so that the PermissionGuard behind it runs for real.
 */
export const adminGuardStub: CanActivate = {
  canActivate(ctx: ExecutionContext): boolean {
    const keyClass = ApiKeyClassENUM.PLATFORM_OPS;
    ctx.switchToHttp().getRequest<RequestWithApiAuth>().apiKey = {
      id: '00000000-0000-4000-8000-000000000001',
      scope: 'admin',
      keyClass,
      scopeMode: defaultScopeModeForKeyClass(keyClass),
      permissions: defaultPermissionsForKeyClass(keyClass),
    };
    return true;
  },
};
