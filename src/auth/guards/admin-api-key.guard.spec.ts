import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { AdminApiKeyGuard } from './admin-api-key.guard.js';
import type { ApiKeyService } from '../services/api-key.service.js';

/**
 * TOKSVC-TEST-004: AdminApiKeyGuard's only prior negative coverage was the
 * e2e missing-X-Admin-Key 401 (admin-api-keys.e2e-spec.ts) plus the
 * revoked-key (!record) case — its `record.scope !== 'admin'` rejection
 * branch was never exercised at any tier.
 */
interface AuthedRequest {
  header: (name: string) => string | undefined;
  apiKeyId?: string;
  apiKey?: { id: string; scope: 'org' | 'admin' };
}

function makeCtx(headers: Record<string, string | undefined>): { ctx: ExecutionContext; req: AuthedRequest } {
  const req: AuthedRequest = {
    header: (name: string) => headers[name.toLowerCase()],
  };
  const ctx = {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  return { ctx, req };
}

function makeApiKeys(result: { id: string; scope: 'org' | 'admin' } | null): { service: ApiKeyService; verify: jest.Mock } {
  const verify = jest.fn().mockResolvedValue(result);
  return { service: { verify } as unknown as ApiKeyService, verify };
}

describe('AdminApiKeyGuard', () => {
  it('happy path — valid X-Admin-Key, admin-scope record sets apiKeyId/apiKey', async () => {
    const { service: apiKeys, verify } = makeApiKeys({ id: 'key-admin-1', scope: 'admin' });
    const guard = new AdminApiKeyGuard(apiKeys);
    const { ctx, req } = makeCtx({ 'x-admin-key': 'tok_admin_secret' });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.apiKeyId).toBe('key-admin-1');
    expect(req.apiKey).toEqual({ id: 'key-admin-1', scope: 'admin' });
    expect(verify).toHaveBeenCalledWith('tok_admin_secret');
  });

  it('missing X-Admin-Key header → UnauthorizedException, verify never called', async () => {
    const { service: apiKeys, verify } = makeApiKeys(null);
    const guard = new AdminApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({});
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Missing X-Admin-Key header'));
    expect(verify).not.toHaveBeenCalled();
  });

  it('verify() returns null (revoked/unknown key) → UnauthorizedException', async () => {
    const { service: apiKeys } = makeApiKeys(null);
    const guard = new AdminApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({ 'x-admin-key': 'tok_admin_revoked' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Invalid admin key'));
  });

  // The scope check — previously untested at any tier.
  it('verify() returns an org-scope record for an admin route → UnauthorizedException (scope check)', async () => {
    const { service: apiKeys } = makeApiKeys({ id: 'key-org-1', scope: 'org' });
    const guard = new AdminApiKeyGuard(apiKeys);
    const { ctx, req } = makeCtx({ 'x-admin-key': 'tok_live_orgkeyusedasadmin' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Invalid admin key'));
    expect(req.apiKey).toBeUndefined();
    expect(req.apiKeyId).toBeUndefined();
  });
});
