import { Inject, Injectable, Optional } from '@nestjs/common';
import type { AuthInfo } from '@modelcontextprotocol/server';
import type { McpServing, McpTokenVerifier } from '@nestjs/mcp';
import { ApiKeyService } from '../../auth/services/api-key.service.js';
import { JwksJwtVerifier, type JwksDocument } from './jwks-jwt.verifier.js';
import {
  attachPrincipalToRequest,
  MCP_AUTH_VALIDATOR,
  readHeaderValue,
  ROLE_TO_SCOPES,
  TOKEN_MCP_SCOPES,
  type McpApiKeyRole,
  type McpAuthValidator,
  type McpPrincipal,
  type McpRequestLike,
} from './mcp-auth.types.js';

export type McpAuthMode = 'auto' | 'custom' | 'oauth' | 'standalone';

const ALLOWED_TOKEN_SCOPES = new Set<string>(TOKEN_MCP_SCOPES);

function isValidMcpRole(value: unknown): value is McpApiKeyRole {
  return value === 'org_viewer' || value === 'viewer' || value === 'operator' || value === 'billing_admin';
}

function isJwtShape(token: string): boolean {
  const parts = token.split('.');
  return parts.length === 3 && parts.every((p) => p.length > 0 && /^[A-Za-z0-9_-]+$/.test(p));
}

function clampAdminReadOnly(principal: McpPrincipal): McpPrincipal {
  if (process.env.MCP_ADMIN_READONLY !== 'true') {
    return principal;
  }
  const hasAnyAdminScope =
    principal.scopes.has('token:admin:read') ||
    principal.scopes.has('token:admin:write') ||
    principal.scopes.has('token:billing:admin');
  if (!hasAnyAdminScope) {
    return principal;
  }
  const nextScopes = new Set<string>();
  if (principal.scopes.has('token:org:read')) nextScopes.add('token:org:read');
  if (principal.scopes.has('token:admin:read')) nextScopes.add('token:admin:read');
  return {
    ...principal,
    role: 'viewer',
    scopes: nextScopes,
  };
}

function extractBearerToken(headers: Record<string, string | string[] | undefined> | undefined): string | null {
  const authHeader = readHeaderValue(headers, 'authorization');
  if (!authHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match ? match[1] : null;
}

@Injectable()
export class McpAuthService implements McpTokenVerifier {
  private jwtVerifier: JwksJwtVerifier | null = null;
  private jwtConfigKey: string | null = null;

  constructor(
    private readonly apiKeys: ApiKeyService,
    @Optional() @Inject(MCP_AUTH_VALIDATOR) private readonly customValidator?: McpAuthValidator,
  ) {}

  /** Optional test hook to inject an offline JWKS fetcher without touching network. */
  configureJwtVerifierForTesting(verifier: JwksJwtVerifier | null): void {
    this.jwtVerifier = verifier;
    this.jwtConfigKey = verifier ? '__test__' : null;
  }

  /** Optional factory helper for tests creating a verifier with an offline fetcher. */
  static buildJwtVerifierFromEnv(jwksFetcher?: (uri: string) => Promise<JwksDocument>): JwksJwtVerifier | null {
    const issuer = process.env.MCP_OAUTH_ISSUER?.trim();
    if (!issuer) return null;
    const audience = process.env.MCP_OAUTH_AUDIENCE?.trim() || process.env.MCP_OAUTH_RESOURCE?.trim() || undefined;
    return new JwksJwtVerifier({
      issuer,
      jwksUri: process.env.MCP_OAUTH_JWKS_URI?.trim() || undefined,
      audience,
      scopesClaim: process.env.MCP_OAUTH_SCOPES_CLAIM?.trim() || undefined,
      roleClaim: process.env.MCP_OAUTH_ROLE_CLAIM?.trim() || undefined,
      orgClaim: process.env.MCP_OAUTH_ORG_CLAIM?.trim() || undefined,
      jwksFetcher,
    });
  }

  getAuthMode(): McpAuthMode | 'invalid' {
    const raw = (process.env.MCP_AUTH_MODE ?? 'auto').trim().toLowerCase();
    if (raw === '') return 'auto';
    if (raw === 'custom' || raw === 'oauth' || raw === 'standalone' || raw === 'auto') {
      return raw;
    }
    return 'invalid';
  }

  isOAuthGateEnabled(): boolean {
    return Boolean(process.env.MCP_OAUTH_ISSUER?.trim() && process.env.MCP_OAUTH_RESOURCE?.trim());
  }

  private getJwtVerifier(): JwksJwtVerifier | null {
    if (this.jwtConfigKey === '__test__') {
      return this.jwtVerifier;
    }
    const issuer = process.env.MCP_OAUTH_ISSUER?.trim();
    if (!issuer) return null;
    const key = [
      issuer,
      process.env.MCP_OAUTH_JWKS_URI ?? '',
      process.env.MCP_OAUTH_AUDIENCE ?? '',
      process.env.MCP_OAUTH_RESOURCE ?? '',
      process.env.MCP_OAUTH_SCOPES_CLAIM ?? '',
      process.env.MCP_OAUTH_ROLE_CLAIM ?? '',
      process.env.MCP_OAUTH_ORG_CLAIM ?? '',
    ].join('|');
    if (!this.jwtVerifier || this.jwtConfigKey !== key) {
      this.jwtVerifier = McpAuthService.buildJwtVerifierFromEnv();
      this.jwtConfigKey = key;
    }
    return this.jwtVerifier;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo | null> {
    const mode = this.getAuthMode();
    if (mode === 'invalid') return null;

    const expectedResource = process.env.MCP_OAUTH_RESOURCE?.trim();
    const resourceUrl = expectedResource && URL.canParse(expectedResource) ? new URL(expectedResource) : undefined;

    if (mode === 'custom') {
      if (!this.customValidator) return null;
      const rawPrincipal = await this.customValidator.validate({
        headers: { authorization: `Bearer ${token}` },
      });
      if (!rawPrincipal) return null;
      const principal = clampAdminReadOnly(rawPrincipal);
      return {
        token,
        clientId: principal.actorId,
        scopes: [...principal.scopes],
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        resource: resourceUrl,
        extra: { principal },
      };
    }

    if (mode === 'oauth') {
      return this.verifyJwtToAuthInfo(token, resourceUrl);
    }

    if (mode === 'standalone') {
      return this.verifyApiKeyToAuthInfo(token, resourceUrl);
    }

    // auto (fail-closed per layer, matching authenticateRequest):
    // custom validator -> oauth JWT -> standalone API key
    if (this.customValidator) {
      const rawPrincipal = await this.customValidator.validate({
        headers: { authorization: `Bearer ${token}` },
      });
      if (!rawPrincipal) return null;
      const principal = clampAdminReadOnly(rawPrincipal);
      return {
        token,
        clientId: principal.actorId,
        scopes: [...principal.scopes],
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        resource: resourceUrl,
        extra: { principal },
      };
    }

    if (this.getJwtVerifier() && isJwtShape(token)) {
      return this.verifyJwtToAuthInfo(token, resourceUrl);
    }

    return this.verifyApiKeyToAuthInfo(token, resourceUrl);
  }

  async authenticateRequest(req: McpRequestLike): Promise<McpPrincipal | null> {
    if (req.mcpPrincipal) {
      return req.mcpPrincipal;
    }

    const mode = this.getAuthMode();
    if (mode === 'invalid') return null;

    if (mode === 'custom') {
      if (!this.customValidator) return null;
      const raw = await this.customValidator.validate(req);
      if (!raw) return null;
      const principal = clampAdminReadOnly(raw);
      attachPrincipalToRequest(req, principal);
      return principal;
    }

    if (mode === 'oauth') {
      const bearer = extractBearerToken(req.headers);
      if (!bearer) return null;
      const verifier = this.getJwtVerifier();
      if (!verifier) return null;
      const verified = await verifier.verify(bearer);
      if (!verified) return null;
      const principal = clampAdminReadOnly(verified.principal);
      attachPrincipalToRequest(req, principal);
      return principal;
    }

    if (mode === 'standalone') {
      const raw = await this.authenticateStandaloneRequest(req);
      if (!raw) return null;
      const principal = clampAdminReadOnly(raw);
      attachPrincipalToRequest(req, principal);
      return principal;
    }

    // auto: (1) injected custom validator -> (2) OAuth JWT if issuer configured & bearer is JWT -> (3) standalone API key
    if (this.customValidator) {
      const raw = await this.customValidator.validate(req);
      if (!raw) return null;
      const principal = clampAdminReadOnly(raw);
      attachPrincipalToRequest(req, principal);
      return principal;
    }

    const bearer = extractBearerToken(req.headers);
    if (bearer && this.getJwtVerifier() && isJwtShape(bearer)) {
      const verified = await this.getJwtVerifier()!.verify(bearer);
      if (!verified) return null;
      const principal = clampAdminReadOnly(verified.principal);
      attachPrincipalToRequest(req, principal);
      return principal;
    }

    const rawApiKeyPrincipal = await this.authenticateStandaloneRequest(req);
    if (!rawApiKeyPrincipal) return null;
    const apiKeyPrincipal = clampAdminReadOnly(rawApiKeyPrincipal);
    attachPrincipalToRequest(req, apiKeyPrincipal);
    return apiKeyPrincipal;
  }

  async resolvePrincipalForServing(serving: McpServing): Promise<McpPrincipal | null> {
    const req = serving.request as McpRequestLike | undefined;
    const authInfoPrincipal = serving.authInfo?.extra?.principal as McpPrincipal | undefined;
    if (authInfoPrincipal) {
      if (req) attachPrincipalToRequest(req, authInfoPrincipal);
      return authInfoPrincipal;
    }
    if (req?.mcpPrincipal) {
      return req.mcpPrincipal;
    }
    if (!req) return null;
    return this.authenticateRequest(req);
  }

  private async verifyJwtToAuthInfo(token: string, resourceUrl: URL | undefined): Promise<AuthInfo | null> {
    const verifier = this.getJwtVerifier();
    if (!verifier) return null;
    const verified = await verifier.verify(token);
    if (!verified) return null;
    const principal = clampAdminReadOnly(verified.principal);
    return {
      token,
      clientId: verified.clientId,
      scopes: [...principal.scopes],
      expiresAt: verified.expiresAt,
      resource: resourceUrl,
      extra: { principal },
    };
  }

  private async verifyApiKeyToAuthInfo(token: string, resourceUrl: URL | undefined): Promise<AuthInfo | null> {
    const principal = await this.verifyApiKeyToken(token);
    if (!principal) return null;
    return {
      token,
      clientId: principal.actorId,
      scopes: [...principal.scopes],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      resource: resourceUrl,
      extra: { principal },
    };
  }

  private async authenticateStandaloneRequest(req: McpRequestLike): Promise<McpPrincipal | null> {
    const adminHeader = readHeaderValue(req.headers, 'x-admin-key');
    if (adminHeader) {
      const record = await this.apiKeys.verify(adminHeader.trim());
      if (!record || record.scope !== 'admin') return null;
      return this.principalFromApiKeyRecord(record);
    }

    const bearer = extractBearerToken(req.headers);
    if (!bearer) return null;
    if (bearer.startsWith('tok_admin_')) {
      const record = await this.apiKeys.verify(bearer);
      if (!record || record.scope !== 'admin') return null;
      return this.principalFromApiKeyRecord(record);
    }
    if (bearer.startsWith('tok_live_')) {
      const record = await this.apiKeys.verify(bearer);
      if (!record || record.scope !== 'org' || !record.orgId) return null;
      return this.principalFromApiKeyRecord(record);
    }
    return null;
  }

  private async verifyApiKeyToken(token: string): Promise<McpPrincipal | null> {
    if (token.startsWith('tok_admin_')) {
      const record = await this.apiKeys.verify(token);
      if (!record || record.scope !== 'admin') return null;
      return this.principalFromApiKeyRecord(record);
    }
    if (token.startsWith('tok_live_')) {
      const record = await this.apiKeys.verify(token);
      if (!record || record.scope !== 'org' || !record.orgId) return null;
      return this.principalFromApiKeyRecord(record);
    }
    return null;
  }

  private principalFromApiKeyRecord(record: {
    id: string;
    scope: 'org' | 'admin';
    orgId?: string | null;
    mcpRole?: string | null;
    mcpScopes?: string[] | null;
  }): McpPrincipal {
    const defaultRole: McpApiKeyRole = record.scope === 'admin' ? 'billing_admin' : 'org_viewer';
    const role: McpApiKeyRole = isValidMcpRole(record.mcpRole) ? record.mcpRole : defaultRole;

    let scopes: string[];
    if (Array.isArray(record.mcpScopes) && record.mcpScopes.length > 0) {
      scopes =
        record.scope === 'org'
          ? record.mcpScopes.filter((s) => s === 'token:org:read')
          : record.mcpScopes.filter((s) => ALLOWED_TOKEN_SCOPES.has(s));
    } else {
      scopes = [...ROLE_TO_SCOPES[role]];
    }

    return clampAdminReadOnly({
      actorId: record.id,
      authMode: 'api_key',
      role,
      scopes: new Set(scopes),
      orgId: record.orgId ?? undefined,
      apiKeyId: record.id,
    });
  }
}
