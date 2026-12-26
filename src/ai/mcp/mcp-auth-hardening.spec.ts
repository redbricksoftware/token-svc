import { jest } from '@jest/globals';
import type { ApiKeyService } from '../../auth/services/api-key.service.js';
import { TokenAiModule } from '../ai.module.js';
import { McpAuthService } from './mcp-auth.service.js';
import { TOOL_SCOPE_REGISTRY } from './mcp-auth.types.js';

describe('McpAuthService hardening', () => {
  const origMode = process.env.MCP_AUTH_MODE;
  const origReadOnly = process.env.MCP_ADMIN_READONLY;
  const origResource = process.env.MCP_OAUTH_RESOURCE;
  const origIssuer = process.env.MCP_OAUTH_ISSUER;

  afterEach(() => {
    if (origMode === undefined) delete process.env.MCP_AUTH_MODE;
    else process.env.MCP_AUTH_MODE = origMode;
    if (origReadOnly === undefined) delete process.env.MCP_ADMIN_READONLY;
    else process.env.MCP_ADMIN_READONLY = origReadOnly;
    if (origResource === undefined) delete process.env.MCP_OAUTH_RESOURCE;
    else process.env.MCP_OAUTH_RESOURCE = origResource;
    if (origIssuer === undefined) delete process.env.MCP_OAUTH_ISSUER;
    else process.env.MCP_OAUTH_ISSUER = origIssuer;
  });

  it('fails closed on unrecognized MCP_AUTH_MODE values', async () => {
    process.env.MCP_AUTH_MODE = 'oaut-typo';
    const apiKeys = { verify: jest.fn(async () => null) } as unknown as ApiKeyService;
    const svc = new McpAuthService(apiKeys);
    expect(svc.getAuthMode()).toBe('invalid');
    expect(await svc.verifyAccessToken('tok_admin_abc')).toBeNull();
    expect(await svc.authenticateRequest({ headers: { 'x-admin-key': 'tok_admin_abc' } })).toBeNull();
  });

  it('clamps MCP_ADMIN_READONLY=true across custom validator principals and handles malformed MCP_OAUTH_RESOURCE', async () => {
    process.env.MCP_AUTH_MODE = 'auto';
    process.env.MCP_ADMIN_READONLY = 'true';
    process.env.MCP_OAUTH_RESOURCE = 'not a valid url';

    const apiKeys = { verify: jest.fn(async () => null) } as unknown as ApiKeyService;
    const customValidator = {
      validate: jest.fn(async () => ({
        actorId: 'custom-admin',
        authMode: 'custom' as const,
        role: 'billing_admin',
        scopes: new Set(['token:admin:read', 'token:admin:write', 'token:billing:admin']),
      })),
    };
    const svc = new McpAuthService(apiKeys, customValidator);

    const authInfo = await svc.verifyAccessToken('custom-tok');
    expect(authInfo).not.toBeNull();
    expect(authInfo?.resource).toBeUndefined();
    expect(authInfo?.scopes).toEqual(['token:admin:read']);

    // In auto mode, when custom validator rejects, verifyAccessToken MUST fail closed (not fall through to API key).
    customValidator.validate.mockResolvedValueOnce(null as never);
    expect(await svc.verifyAccessToken('tok_admin_should_not_be_tried')).toBeNull();
    expect(apiKeys.verify).not.toHaveBeenCalled();
  });

  it('clamps org API key mcpScopes to token:org:read only', async () => {
    process.env.MCP_AUTH_MODE = 'standalone';
    delete process.env.MCP_ADMIN_READONLY;
    const apiKeys = {
      verify: jest.fn(async () => ({
        id: 'org-key-1',
        scope: 'org' as const,
        orgId: 'org-1',
        mcpRole: 'org_viewer',
        mcpScopes: ['token:org:read', 'token:billing:admin'],
      })),
    } as unknown as ApiKeyService;
    const svc = new McpAuthService(apiKeys);
    const principal = await svc.authenticateRequest({
      headers: { authorization: 'Bearer tok_live_abc' },
    });
    expect(principal).not.toBeNull();
    expect([...principal!.scopes]).toEqual(['token:org:read']);
  });

  it('requires token:billing:admin for credit policy, org webhook, and billing target mutations', () => {
    for (const tool of [
      'token_svc_update_credit_policy',
      'token_svc_update_org_webhooks',
      'token_svc_create_billing_target',
      'token_svc_update_billing_target',
    ]) {
      expect(TOOL_SCOPE_REGISTRY.get(tool)).toEqual(['token:billing:admin']);
    }
  });

  it('TokenAiModule.register only exports its own providers or imported modules', () => {
    const dyn = TokenAiModule.register();
    const providers = new Set(dyn.providers ?? []);
    const imports = new Set(dyn.imports ?? []);
    for (const exp of dyn.exports ?? []) {
      expect(providers.has(exp as never) || imports.has(exp as never)).toBe(true);
    }
  });
});
