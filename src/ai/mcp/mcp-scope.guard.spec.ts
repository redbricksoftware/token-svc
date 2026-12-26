import { ForbiddenException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { McpAuthService } from './mcp-auth.service.js';
import type { McpPrincipal } from './mcp-auth.types.js';
import { McpScopeGuard } from './mcp-scope.guard.js';

describe('McpScopeGuard', () => {
  const orgPrincipal: McpPrincipal = {
    actorId: 'u1',
    authMode: 'api_key',
    role: 'org_viewer',
    scopes: new Set(['token:org:read']),
    orgId: 'org-1',
  };
  const adminPrincipal: McpPrincipal = {
    actorId: 'a1',
    authMode: 'api_key',
    role: 'billing_admin',
    scopes: new Set(['token:admin:read', 'token:admin:write', 'token:billing:admin']),
  };

  function makeMcpCtx(opts: { name?: string; req?: Record<string, unknown>; authPrincipal?: McpPrincipal }) {
    return {
      getType: () => 'mcp',
      getHandler: () => ({}),
      getClass: () => ({}),
      getArgs: () => [
        {},
        {
          name: opts.name,
          request: opts.req,
          authInfo: opts.authPrincipal ? { extra: { principal: opts.authPrincipal } } : undefined,
        },
      ],
      getArgByIndex: (i: number) =>
        i === 1
          ? {
              name: opts.name,
              request: opts.req,
              authInfo: opts.authPrincipal ? { extra: { principal: opts.authPrincipal } } : undefined,
            }
          : {},
    } as unknown as ExecutionContext;
  }

  function makeGuard(authPrincipal: McpPrincipal | null, metaScopes?: string[]) {
    const authService = {
      authenticateRequest: jest.fn().mockResolvedValue(authPrincipal),
    } as unknown as McpAuthService;
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(metaScopes),
    } as unknown as Reflector;
    return { guard: new McpScopeGuard(authService, reflector), authService, reflector };
  }

  it('rejects unauthenticated MCP calls and handles fallback request creation', async () => {
    const { guard } = makeGuard(null);
    await expect(guard.canActivate(makeMcpCtx({ name: 'org_get_credit_balance' }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects unregistered tools with 403', async () => {
    const { guard } = makeGuard(adminPrincipal, []);
    await expect(guard.canActivate(makeMcpCtx({ name: 'unregistered_tool', authPrincipal: adminPrincipal }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('rejects org tool without orgId and insufficient scopes', async () => {
    const { guard } = makeGuard(adminPrincipal, ['token:org:read']);
    await expect(guard.canActivate(makeMcpCtx({ name: 'org_tool', authPrincipal: adminPrincipal }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    const { guard: g2 } = makeGuard(orgPrincipal, ['token:admin:write']);
    await expect(g2.canActivate(makeMcpCtx({ name: 'admin_tool', authPrincipal: orgPrincipal }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('allows authorized MCP calls and HTTP calls, rejecting unauthenticated HTTP calls', async () => {
    const { guard } = makeGuard(orgPrincipal, ['token:org:read']);
    expect(await guard.canActivate(makeMcpCtx({ name: 'org_tool', req: {}, authPrincipal: orgPrincipal }))).toBe(true);

    const httpCtx = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }),
    } as unknown as ExecutionContext;
    expect(await guard.canActivate(httpCtx)).toBe(true);

    const { guard: unauth } = makeGuard(null);
    await expect(unauth.canActivate(httpCtx)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
