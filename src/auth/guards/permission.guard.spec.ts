import { describe, expect, it, jest } from '@jest/globals';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { OrgHierarchyService } from '../../organizations/services/org-hierarchy.service.js';
import { PermissionGuard } from './permission.guard.js';

function makeHttpCtx(req: Record<string, unknown>): ExecutionContext {
  return {
    getType: () => 'http',
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
}

describe('PermissionGuard', () => {
  it('blocks platform keys missing the required permission (no god-mode bypass)', async () => {
    const reflector = { getAllAndOverride: () => ['billing:submit'] } as unknown as Reflector;
    const guard = new PermissionGuard(reflector);
    const ctx = makeHttpCtx({
      apiKey: { id: 'k1', scope: 'admin', scopeMode: 'platform', permissions: ['catalog:write'] },
      params: {},
    });
    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });

  it('allows org_subtree key on descendant org and blocks outside-subtree org', async () => {
    const reflector = { getAllAndOverride: () => ['org:manage'] } as unknown as Reflector;
    const hierarchy = {
      isDescendant: jest.fn(async (ancestor: string, target: string) => ancestor === 'parent' && target === 'child'),
    } as unknown as OrgHierarchyService;
    const guard = new PermissionGuard(reflector, hierarchy);

    const allowedCtx = makeHttpCtx({
      orgId: 'parent',
      baseUrl: '/v1/admin/organizations',
      params: { orgId: 'child' },
      apiKey: { id: 'k2', scope: 'org', scopeMode: 'org_subtree', permissions: ['org:manage'] },
    });
    await expect(guard.canActivate(allowedCtx)).resolves.toBe(true);

    const deniedCtx = makeHttpCtx({
      orgId: 'parent',
      baseUrl: '/v1/admin/organizations',
      params: { orgId: 'other-tenant' },
      apiKey: { id: 'k2', scope: 'org', scopeMode: 'org_subtree', permissions: ['org:manage'] },
    });
    await expect(guard.canActivate(deniedCtx)).rejects.toThrow(ForbiddenException);
  });

  it('blocks single_org key on any other org including a child', async () => {
    const reflector = { getAllAndOverride: () => ['credit:reserve'] } as unknown as Reflector;
    const guard = new PermissionGuard(reflector);
    const ctx = makeHttpCtx({
      orgId: 'parent',
      params: { orgId: 'child' },
      apiKey: { id: 'k3', scope: 'org', scopeMode: 'single_org', permissions: ['credit:reserve'] },
    });
    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });
});
