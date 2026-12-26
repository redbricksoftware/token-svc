import type { ApiKeyService } from '../../auth/services/api-key.service.js';
import type { JwksJwtVerifier } from './jwks-jwt.verifier.js';
import type { McpAuthValidator, McpPrincipal } from './mcp-auth.types.js';
import { McpAuthService } from './mcp-auth.service.js';

describe('McpAuthService', () => {
  const origEnv = process.env;

  beforeEach(() => {
    process.env = { ...origEnv };
    delete process.env.MCP_AUTH_MODE;
    delete process.env.MCP_ADMIN_READONLY;
    delete process.env.MCP_OAUTH_ISSUER;
    delete process.env.MCP_OAUTH_RESOURCE;
    delete process.env.MCP_OAUTH_AUDIENCE;
    delete process.env.MCP_OAUTH_JWKS_URI;
  });

  afterAll(() => {
    process.env = origEnv;
  });

  const adminPrincipal: McpPrincipal = {
    actorId: 'admin-1',
    authMode: 'oauth',
    role: 'billing_admin',
    scopes: new Set(['token:org:read', 'token:admin:read', 'token:admin:write', 'token:billing:admin']),
  };

  function makeSvc(opts: { apiKeyRecord?: unknown; customPrincipal?: McpPrincipal | null; jwtResult?: unknown } = {}) {
    const apiKeys = {
      verify: jest.fn().mockResolvedValue(opts.apiKeyRecord ?? null),
    } as unknown as ApiKeyService;
    const customValidator = opts.customPrincipal !== undefined
      ? ({ validate: jest.fn().mockResolvedValue(opts.customPrincipal) } as McpAuthValidator)
      : undefined;
    const svc = new McpAuthService(apiKeys, customValidator);
    if (opts.jwtResult !== undefined) {
      svc.configureJwtVerifierForTesting({
        verify: jest.fn().mockResolvedValue(opts.jwtResult),
      } as unknown as JwksJwtVerifier);
    }
    return { svc, apiKeys, customValidator };
  }

  it('parses auth modes and isOAuthGateEnabled', () => {
    const { svc } = makeSvc();
    expect(svc.getAuthMode()).toBe('auto');
    process.env.MCP_AUTH_MODE = '  ';
    expect(svc.getAuthMode()).toBe('auto');
    process.env.MCP_AUTH_MODE = 'OAUTH';
    expect(svc.getAuthMode()).toBe('oauth');
    process.env.MCP_AUTH_MODE = 'custom';
    expect(svc.getAuthMode()).toBe('custom');
    process.env.MCP_AUTH_MODE = 'standalone';
    expect(svc.getAuthMode()).toBe('standalone');
    process.env.MCP_AUTH_MODE = 'bogus';
    expect(svc.getAuthMode()).toBe('invalid');

    expect(svc.isOAuthGateEnabled()).toBe(false);
    process.env.MCP_OAUTH_ISSUER = 'https://issuer.example.com';
    process.env.MCP_OAUTH_RESOURCE = 'https://mcp.example.com';
    expect(svc.isOAuthGateEnabled()).toBe(true);
  });

  it('buildJwtVerifierFromEnv returns null without issuer and constructs verifier with issuer', () => {
    expect(McpAuthService.buildJwtVerifierFromEnv()).toBeNull();
    process.env.MCP_OAUTH_ISSUER = 'https://issuer.example.com';
    process.env.MCP_OAUTH_RESOURCE = 'https://mcp.example.com';
    expect(McpAuthService.buildJwtVerifierFromEnv()).not.toBeNull();
  });

  it('verifyAccessToken handles invalid, custom, oauth, standalone, and auto modes plus readonly clamp', async () => {
    process.env.MCP_AUTH_MODE = 'invalid';
    expect(await makeSvc().svc.verifyAccessToken('tok')).toBeNull();

    // custom without validator
    process.env.MCP_AUTH_MODE = 'custom';
    expect(await makeSvc().svc.verifyAccessToken('tok')).toBeNull();

    // custom with validator + MCP_ADMIN_READONLY clamp
    process.env.MCP_ADMIN_READONLY = 'true';
    process.env.MCP_OAUTH_RESOURCE = 'https://mcp.example.com';
    const custom = makeSvc({ customPrincipal: adminPrincipal });
    const info = await custom.svc.verifyAccessToken('tok');
    expect(info?.scopes.sort()).toEqual(['token:admin:read', 'token:org:read']);

    // custom rejecting
    expect(await makeSvc({ customPrincipal: null }).svc.verifyAccessToken('tok')).toBeNull();

    // oauth mode
    process.env.MCP_AUTH_MODE = 'oauth';
    delete process.env.MCP_ADMIN_READONLY;
    const oauthSvc = makeSvc({
      jwtResult: { principal: adminPrincipal, clientId: 'c1', expiresAt: 9999999999, claims: {} },
    });
    expect((await oauthSvc.svc.verifyAccessToken('a.b.c'))?.clientId).toBe('c1');
    expect(await makeSvc({ jwtResult: null }).svc.verifyAccessToken('a.b.c')).toBeNull();

    // standalone mode
    process.env.MCP_AUTH_MODE = 'standalone';
    expect(await makeSvc().svc.verifyAccessToken('unknown_prefix')).toBeNull();
    const adminKey = makeSvc({ apiKeyRecord: { id: 'k1', scope: 'admin', mcpRole: 'operator', mcpScopes: ['token:admin:read', 'invalid'] } });
    expect((await adminKey.svc.verifyAccessToken('tok_admin_abc'))?.scopes).toEqual(['token:admin:read']);

    const orgKey = makeSvc({ apiKeyRecord: { id: 'k2', scope: 'org', orgId: 'o1', mcpScopes: ['token:org:read', 'token:admin:write'] } });
    expect((await orgKey.svc.verifyAccessToken('tok_live_abc'))?.scopes).toEqual(['token:org:read']);
    expect(await makeSvc({ apiKeyRecord: { id: 'k2', scope: 'org', orgId: null } }).svc.verifyAccessToken('tok_live_abc')).toBeNull();
    expect(await makeSvc({ apiKeyRecord: { id: 'k1', scope: 'org' } }).svc.verifyAccessToken('tok_admin_abc')).toBeNull();

    // auto mode routes to custom -> jwt -> api key
    process.env.MCP_AUTH_MODE = 'auto';
    expect((await makeSvc({ customPrincipal: adminPrincipal }).svc.verifyAccessToken('tok'))?.clientId).toBe('admin-1');
    expect(await makeSvc({ customPrincipal: null }).svc.verifyAccessToken('tok')).toBeNull();
    expect((await makeSvc({ jwtResult: { principal: adminPrincipal, clientId: 'jwt-c', expiresAt: 1, claims: {} } }).svc.verifyAccessToken('aaa.bbb.ccc'))?.clientId).toBe('jwt-c');
    expect((await makeSvc({ apiKeyRecord: { id: 'k3', scope: 'admin' } }).svc.verifyAccessToken('tok_admin_xyz'))?.clientId).toBe('k3');
  });

  it('authenticateRequest and resolvePrincipalForServing handle all modes and header formats', async () => {
    const { svc: cachedSvc } = makeSvc();
    expect(await cachedSvc.authenticateRequest({ headers: {}, mcpPrincipal: adminPrincipal })).toBe(adminPrincipal);

    process.env.MCP_AUTH_MODE = 'invalid';
    expect(await makeSvc().svc.authenticateRequest({ headers: {} })).toBeNull();

    process.env.MCP_AUTH_MODE = 'custom';
    expect(await makeSvc().svc.authenticateRequest({ headers: {} })).toBeNull();
    expect(await makeSvc({ customPrincipal: null }).svc.authenticateRequest({ headers: {} })).toBeNull();
    expect(await makeSvc({ customPrincipal: adminPrincipal }).svc.authenticateRequest({ headers: {} })).toMatchObject({ actorId: 'admin-1' });

    process.env.MCP_AUTH_MODE = 'oauth';
    expect(await makeSvc().svc.authenticateRequest({ headers: {} })).toBeNull();
    expect(await makeSvc({ jwtResult: null }).svc.authenticateRequest({ headers: { authorization: 'Bearer a.b.c' } })).toBeNull();
    expect(
      await makeSvc({ jwtResult: { principal: adminPrincipal, clientId: 'c1', expiresAt: 1, claims: {} } }).svc.authenticateRequest({
        headers: { authorization: 'Bearer a.b.c' },
      }),
    ).toMatchObject({ actorId: 'admin-1' });

    process.env.MCP_AUTH_MODE = 'standalone';
    expect(await makeSvc().svc.authenticateRequest({ headers: {} })).toBeNull();
    expect(await makeSvc({ apiKeyRecord: { id: 'a1', scope: 'admin' } }).svc.authenticateRequest({ headers: { 'x-admin-key': 'tok_admin_1' } })).toMatchObject({ actorId: 'a1' });
    expect(await makeSvc({ apiKeyRecord: { id: 'o1', scope: 'org', orgId: 'org-1' } }).svc.authenticateRequest({ headers: { authorization: 'Bearer tok_live_1' } })).toMatchObject({ orgId: 'org-1' });
    expect(await makeSvc({ apiKeyRecord: null }).svc.authenticateRequest({ headers: { authorization: 'Bearer tok_admin_1' } })).toBeNull();
    expect(await makeSvc().svc.authenticateRequest({ headers: { authorization: 'Bearer other_tok' } })).toBeNull();

    // auto mode fallback
    process.env.MCP_AUTH_MODE = 'auto';
    expect(await makeSvc({ jwtResult: { principal: adminPrincipal, clientId: 'c', expiresAt: 1, claims: {} } }).svc.authenticateRequest({ headers: { authorization: 'Bearer a.b.c' } })).toMatchObject({ actorId: 'admin-1' });
    expect(await makeSvc({ customPrincipal: adminPrincipal }).svc.authenticateRequest({ headers: {} })).toMatchObject({ actorId: 'admin-1' });

    // resolvePrincipalForServing
    const req: { mcpPrincipal?: McpPrincipal } = {};
    expect(await makeSvc().svc.resolvePrincipalForServing({ request: req, authInfo: { extra: { principal: adminPrincipal } } } as never)).toBe(adminPrincipal);
    expect(req.mcpPrincipal).toBe(adminPrincipal);
    expect(await makeSvc().svc.resolvePrincipalForServing({ request: req } as never)).toBe(adminPrincipal);
    expect(await makeSvc().svc.resolvePrincipalForServing({} as never)).toBeNull();
    expect(await makeSvc({ apiKeyRecord: { id: 'k1', scope: 'admin' } }).svc.resolvePrincipalForServing({ request: { headers: { 'x-admin-key': 'tok_admin_1' } } } as never)).toMatchObject({ actorId: 'k1' });
  });
});
