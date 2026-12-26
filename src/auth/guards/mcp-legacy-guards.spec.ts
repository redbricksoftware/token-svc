import { ForbiddenException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import type { ApiKeyService } from '../services/api-key.service.js';
import type { McpPrincipal } from '../../ai/mcp/mcp-auth.types.js';
import { AdminApiKeyGuard } from './admin-api-key.guard.js';
import { OrgApiKeyGuard } from './org-api-key.guard.js';

function makeMcpCtx(toolName: string, principal?: McpPrincipal): ExecutionContext {
  const request: Record<string, unknown> = { headers: {} };
  const extra = principal ? { principal } : undefined;
  const ctxObj = { request, authInfo: { extra }, name: toolName };
  return {
    getType: () => 'mcp',
    getHandler: () => ({ name: toolName }),
    getArgs: () => [{}, ctxObj],
    getArgByIndex: (i: number) => (i === 0 ? {} : ctxObj),
  } as unknown as ExecutionContext;
}

describe('Legacy MCP guards enforce TOOL_SCOPE_REGISTRY and OAuth principals', () => {
  const dummyApiKeys = {} as ApiKeyService;
  const adminGuard = new AdminApiKeyGuard(dummyApiKeys);
  const orgGuard = new OrgApiKeyGuard(dummyApiKeys);

  it('blocks viewer and operator from calling token:billing:admin proposal tools via MCP', async () => {
    const viewer: McpPrincipal = {
      actorId: 'u-viewer',
      authMode: 'oauth',
      role: 'viewer',
      scopes: new Set(['token:admin:read']),
    };
    const operator: McpPrincipal = {
      actorId: 'u-op',
      authMode: 'oauth',
      role: 'operator',
      scopes: new Set(['token:admin:read', 'token:admin:write']),
    };
    const billingAdmin: McpPrincipal = {
      actorId: 'u-ba',
      authMode: 'oauth',
      role: 'billing_admin',
      scopes: new Set(['token:admin:read', 'token:admin:write', 'token:billing:admin']),
    };

    await expect(adminGuard.canActivate(makeMcpCtx('admin_propose_credit_grant', viewer))).rejects.toThrow(
      ForbiddenException,
    );
    await expect(adminGuard.canActivate(makeMcpCtx('admin_propose_credit_grant', operator))).rejects.toThrow(
      ForbiddenException,
    );
    await expect(adminGuard.canActivate(makeMcpCtx('admin_cross_org_cost_summary', viewer))).resolves.toBe(true);
    await expect(adminGuard.canActivate(makeMcpCtx('admin_propose_credit_grant', billingAdmin))).resolves.toBe(true);
    await expect(adminGuard.canActivate(makeMcpCtx('unregistered_tool', billingAdmin))).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('authenticates OAuth org principals on legacy OrgApiKeyGuard and rejects missing orgId', async () => {
    const orgPrincipal: McpPrincipal = {
      actorId: 'u-org',
      authMode: 'oauth',
      role: 'org_viewer',
      scopes: new Set(['token:org:read']),
      orgId: 'org-123',
    };
    const noOrgPrincipal: McpPrincipal = {
      actorId: 'u-noorg',
      authMode: 'oauth',
      role: 'org_viewer',
      scopes: new Set(['token:org:read']),
    };

    await expect(orgGuard.canActivate(makeMcpCtx('org_get_credit_balance', orgPrincipal))).resolves.toBe(true);
    await expect(orgGuard.canActivate(makeMcpCtx('org_get_credit_balance', noOrgPrincipal))).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(orgGuard.canActivate(makeMcpCtx('unregistered_org_tool', orgPrincipal))).rejects.toThrow(
      ForbiddenException,
    );
  });
});
