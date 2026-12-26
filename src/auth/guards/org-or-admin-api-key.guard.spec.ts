import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { OrgOrAdminApiKeyGuard } from './org-or-admin-api-key.guard.js';
import type { ApiKeyService } from '../services/api-key.service.js';

interface AuthedRequest {
  header: (name: string) => string | undefined;
  apiKey?: { id: string; scope: 'org' | 'admin'; orgId?: string };
  apiKeyId?: string;
  orgId?: string;
}

function makeCtx(headers: Record<string, string | undefined>): { ctx: ExecutionContext; req: AuthedRequest } {
  const req: AuthedRequest = {
    header: (name: string) => headers[name.toLowerCase()],
  };
  const ctx = {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
  return { ctx, req };
}

function makeApiKeys(result: { id: string; scope: 'org' | 'admin'; orgId?: string } | null): { service: ApiKeyService; verify: jest.Mock } {
  const verify = jest.fn().mockResolvedValue(result);
  return { service: { verify } as unknown as ApiKeyService, verify };
}

describe('OrgOrAdminApiKeyGuard', () => {
  it('admin key happy path — sets apiKey.scope=admin, leaves orgId undefined', async () => {
    const { service: apiKeys, verify } = makeApiKeys({ id: 'key-1', scope: 'admin' });
    const guard = new OrgOrAdminApiKeyGuard(apiKeys);
    const { ctx, req } = makeCtx({ 'x-admin-key': 'secret-admin-key' });
    const result = await guard.canActivate(ctx);
    expect(result).toBe(true);
    expect(req.apiKey).toEqual({ id: 'key-1', scope: 'admin' });
    expect(req.apiKeyId).toBe('key-1');
    expect(req.orgId).toBeUndefined();
    expect(verify).toHaveBeenCalledWith('secret-admin-key');
  });

  it('org bearer happy path — sets apiKey.scope=org and orgId', async () => {
    const { service: apiKeys, verify } = makeApiKeys({ id: 'key-2', scope: 'org', orgId: 'org-abc' });
    const guard = new OrgOrAdminApiKeyGuard(apiKeys);
    const { ctx, req } = makeCtx({ authorization: 'Bearer tok_live_sometoken123' });
    const result = await guard.canActivate(ctx);
    expect(result).toBe(true);
    expect(req.apiKey).toEqual({ id: 'key-2', scope: 'org' });
    expect(req.apiKeyId).toBe('key-2');
    expect(req.orgId).toBe('org-abc');
    expect(verify).toHaveBeenCalledWith('tok_live_sometoken123');
  });

  it('both headers present — admin key wins (X-Admin-Key precedence)', async () => {
    const { service: apiKeys, verify } = makeApiKeys({ id: 'key-admin', scope: 'admin' });
    const guard = new OrgOrAdminApiKeyGuard(apiKeys);
    const { ctx, req } = makeCtx({
      'x-admin-key': 'secret-admin-key',
      authorization: 'Bearer tok_live_sometoken123',
    });
    const result = await guard.canActivate(ctx);
    expect(result).toBe(true);
    expect(req.apiKey?.scope).toBe('admin');
    expect(verify).toHaveBeenCalledWith('secret-admin-key');
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('no headers — throws UnauthorizedException with correct message', async () => {
    const { service: apiKeys } = makeApiKeys(null);
    const guard = new OrgOrAdminApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({});
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Missing X-Admin-Key or Authorization Bearer header'));
  });

  it('admin header present but verify returns null — throws UnauthorizedException', async () => {
    const { service: apiKeys } = makeApiKeys(null);
    const guard = new OrgOrAdminApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({ 'x-admin-key': 'bad-key' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Invalid admin key'));
  });

  it('bearer present but verify returns null — throws UnauthorizedException', async () => {
    const { service: apiKeys } = makeApiKeys(null);
    const guard = new OrgOrAdminApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({ authorization: 'Bearer tok_live_badtoken' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Invalid API key'));
  });

  it('bearer present but verify returns admin-scope record — throws UnauthorizedException', async () => {
    const { service: apiKeys } = makeApiKeys({ id: 'key-3', scope: 'admin' });
    const guard = new OrgOrAdminApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({ authorization: 'Bearer tok_live_admintoken' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Invalid API key'));
  });

  it('admin header present but verify returns org-scope record — throws UnauthorizedException', async () => {
    const { service: apiKeys } = makeApiKeys({ id: 'key-4', scope: 'org', orgId: 'org-xyz' });
    const guard = new OrgOrAdminApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({ 'x-admin-key': 'org-key-used-as-admin' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Invalid admin key'));
  });

  it('supports tok_admin_ / tok_ops_ bearer keys and rejects invalid ones', async () => {
    const { service: ok } = makeApiKeys({ id: 'ak-1', scope: 'admin' });
    const { ctx, req } = makeCtx({ authorization: 'Bearer tok_ops_secret123' });
    expect(await new OrgOrAdminApiKeyGuard(ok).canActivate(ctx)).toBe(true);
    expect(req.apiKey?.scope).toBe('admin');

    const { service: bad } = makeApiKeys(null);
    const { ctx: badCtx } = makeCtx({ authorization: 'Bearer tok_admin_bad' });
    await expect(new OrgOrAdminApiKeyGuard(bad).canActivate(badCtx)).rejects.toThrow('Invalid admin key');
  });

  it('handles ai/mcp execution contexts', async () => {
    const { service: apiKeys } = makeApiKeys(null);
    const guard = new OrgOrAdminApiKeyGuard(apiKeys);
    const okAi = {
      getType: () => 'ai',
      getArgs: () => [{}, { user: { scope: 'admin', apiKeyId: 'ak-1' } }],
      getArgByIndex: (i: number) => (i === 1 ? { user: { scope: 'admin', apiKeyId: 'ak-1' } } : {}),
    } as unknown as ExecutionContext;
    expect(await guard.canActivate(okAi)).toBe(true);

    const badAi = {
      getType: () => 'ai',
      getArgs: () => [{}, {}],
      getArgByIndex: () => ({}),
    } as unknown as ExecutionContext;
    await expect(guard.canActivate(badAi)).rejects.toThrow(UnauthorizedException);
  });
});
