import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { OrgApiKeyGuard } from './org-api-key.guard.js';
import type { ApiKeyService } from '../services/api-key.service.js';

/**
 * TOKSVC-TEST-004: OrgApiKeyGuard's bearer parser and scope/orgId enforcement
 * had no dedicated negative-path coverage — only OrgOrAdminApiKeyGuard had a
 * spec, and it (plus e2e) only ever sends well-formed valid bearers.
 */
interface AuthedRequest {
  header: (name: string) => string | undefined;
  orgId?: string;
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

function makeApiKeys(result: { id: string; scope: 'org' | 'admin'; orgId?: string } | null): { service: ApiKeyService; verify: jest.Mock } {
  const verify = jest.fn().mockResolvedValue(result);
  return { service: { verify } as unknown as ApiKeyService, verify };
}

describe('OrgApiKeyGuard', () => {
  it('happy path — valid Bearer tok_live_ token, org-scope record sets orgId/apiKeyId/apiKey', async () => {
    const { service: apiKeys, verify } = makeApiKeys({ id: 'key-1', scope: 'org', orgId: 'org-abc' });
    const guard = new OrgApiKeyGuard(apiKeys);
    const { ctx, req } = makeCtx({ authorization: 'Bearer tok_live_sometoken123' });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.orgId).toBe('org-abc');
    expect(req.apiKeyId).toBe('key-1');
    expect(req.apiKey).toEqual({ id: 'key-1', scope: 'org' });
    expect(verify).toHaveBeenCalledWith('tok_live_sometoken123');
  });

  it('missing Authorization header → UnauthorizedException, verify never called', async () => {
    const { service: apiKeys, verify } = makeApiKeys(null);
    const guard = new OrgApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({});
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Missing or malformed Authorization header'));
    expect(verify).not.toHaveBeenCalled();
  });

  it('malformed Authorization header (no Bearer prefix) → UnauthorizedException', async () => {
    const { service: apiKeys, verify } = makeApiKeys(null);
    const guard = new OrgApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({ authorization: 'tok_live_sometoken123' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Missing or malformed Authorization header'));
    expect(verify).not.toHaveBeenCalled();
  });

  it('Bearer token missing the tok_live_ prefix → UnauthorizedException, verify never called', async () => {
    const { service: apiKeys, verify } = makeApiKeys(null);
    const guard = new OrgApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({ authorization: 'Bearer some-other-token' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Missing or malformed Authorization header'));
    expect(verify).not.toHaveBeenCalled();
  });

  it('Bearer with no token after the prefix → UnauthorizedException', async () => {
    const { service: apiKeys, verify } = makeApiKeys(null);
    const guard = new OrgApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({ authorization: 'Bearer ' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
    expect(verify).not.toHaveBeenCalled();
  });

  it('verify() returns null (unknown/revoked key) → UnauthorizedException', async () => {
    const { service: apiKeys } = makeApiKeys(null);
    const guard = new OrgApiKeyGuard(apiKeys);
    const { ctx } = makeCtx({ authorization: 'Bearer tok_live_unknown' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Invalid API key'));
  });

  it('verify() returns an admin-scope record for a Bearer route → UnauthorizedException (scope check)', async () => {
    const { service: apiKeys } = makeApiKeys({ id: 'key-admin', scope: 'admin' });
    const guard = new OrgApiKeyGuard(apiKeys);
    const { ctx, req } = makeCtx({ authorization: 'Bearer tok_live_adminkeyusedhere' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Invalid API key'));
    expect(req.orgId).toBeUndefined();
  });

  it('verify() returns an org-scope record with no orgId (data integrity edge case) → UnauthorizedException', async () => {
    const { service: apiKeys } = makeApiKeys({ id: 'key-2', scope: 'org', orgId: undefined });
    const guard = new OrgApiKeyGuard(apiKeys);
    const { ctx, req } = makeCtx({ authorization: 'Bearer tok_live_noorgid' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(new UnauthorizedException('Invalid API key'));
    expect(req.orgId).toBeUndefined();
  });
});
