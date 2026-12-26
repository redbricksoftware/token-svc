import { SetMetadata } from '@nestjs/common';
import type { ApiKeyPermission } from '../permissions.js';

export const REQUIRED_PERMISSIONS_KEY = 'required_permissions';

/**
 * Declares least-privilege permissions required to invoke a route handler or controller.
 * Evaluated by {@link PermissionGuard}.
 */
export const RequirePermissions = (...permissions: ApiKeyPermission[]) =>
  SetMetadata(REQUIRED_PERMISSIONS_KEY, permissions);
