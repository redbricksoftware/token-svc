import { createPublicKey, verify as cryptoVerify, type KeyObject, type webcrypto } from 'node:crypto';
import { ROLE_TO_SCOPES, type McpApiKeyRole, type McpPrincipal } from './mcp-auth.types.js';

export type JwkKey = webcrypto.JsonWebKey & { kid?: string; alg?: string; use?: string };

export interface JwksDocument {
  keys: JwkKey[];
}

export interface JwksJwtVerifierConfig {
  issuer: string;
  jwksUri?: string;
  audience?: string | string[];
  scopesClaim?: string;
  roleClaim?: string;
  orgClaim?: string;
  clockSkewSeconds?: number;
  cacheTtlMs?: number;
  jwksFetcher?: (uri: string) => Promise<JwksDocument>;
}

export interface VerifiedJwtResult {
  principal: McpPrincipal;
  expiresAt: number;
  clientId: string;
  claims: Record<string, unknown>;
}

const ALLOWED_ALGS = new Set(['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512', 'EdDSA']);

const ALG_TO_NODE_HASH: Readonly<Record<string, string | null>> = {
  RS256: 'sha256',
  RS384: 'sha384',
  RS512: 'sha512',
  ES256: 'sha256',
  ES384: 'sha384',
  ES512: 'sha512',
  EdDSA: null,
};

const DEFAULT_CLOCK_SKEW_SECONDS = 30;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function defaultJwksFetcher(uri: string): Promise<JwksDocument> {
  return fetch(uri, { headers: { Accept: 'application/json' } }).then(async (res) => {
    if (!res.ok) {
      throw new Error(`JWKS fetch failed with status ${res.status}`);
    }
    const body = (await res.json()) as unknown;
    if (!body || typeof body !== 'object' || !Array.isArray((body as JwksDocument).keys)) {
      throw new Error('Invalid JWKS document');
    }
    return body as JwksDocument;
  });
}

function isMcpRole(value: unknown): value is McpApiKeyRole {
  return value === 'org_viewer' || value === 'viewer' || value === 'operator' || value === 'billing_admin';
}

export class JwksJwtVerifier {
  private readonly issuer: string;
  private readonly explicitJwksUri?: string;
  private readonly audiences: string[];
  private readonly scopesClaim: string;
  private readonly roleClaim: string;
  private readonly orgClaim: string;
  private readonly clockSkewSeconds: number;
  private readonly cacheTtlMs: number;
  private readonly jwksFetcher: (uri: string) => Promise<JwksDocument>;

  private cachedJwksUri: string | null = null;
  private cachedKeys: JwkKey[] = [];
  private cacheExpiresAt = 0;

  constructor(config: JwksJwtVerifierConfig) {
    this.issuer = config.issuer.replace(/\/+$/, '');
    this.explicitJwksUri = config.jwksUri;
    this.audiences = Array.isArray(config.audience)
      ? config.audience.filter(Boolean)
      : config.audience
        ? [config.audience]
        : [];
    this.scopesClaim = config.scopesClaim ?? 'scope';
    this.roleClaim = config.roleClaim ?? 'role';
    this.orgClaim = config.orgClaim ?? 'org_id';
    this.clockSkewSeconds = config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    this.cacheTtlMs = config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.jwksFetcher = config.jwksFetcher ?? defaultJwksFetcher;
  }

  async verify(token: string): Promise<VerifiedJwtResult | null> {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    if (!headerB64 || !payloadB64 || !sigB64) return null;

    const header = decodeBase64UrlJson(headerB64);
    const payload = decodeBase64UrlJson(payloadB64);
    if (!header || !payload) return null;

    const alg = header.alg;
    if (typeof alg !== 'string' || !ALLOWED_ALGS.has(alg)) {
      return null;
    }

    const kid = typeof header.kid === 'string' ? header.kid : undefined;
    const keyObj = await this.resolveKey(kid, alg);
    if (!keyObj) return null;

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    let signature: Buffer;
    try {
      signature = Buffer.from(sigB64, 'base64url');
    } catch {
      return null;
    }

    const hashAlg = ALG_TO_NODE_HASH[alg];
    const isEc = alg.startsWith('ES');
    let sigValid: boolean;
    try {
      if (isEc) {
        sigValid = cryptoVerify(
          hashAlg,
          signingInput,
          { key: keyObj, dsaEncoding: 'ieee-p1363' },
          signature,
        );
      } else {
        sigValid = cryptoVerify(hashAlg, signingInput, keyObj, signature);
      }
    } catch {
      return null;
    }
    if (!sigValid) return null;

    const nowSec = Math.floor(Date.now() / 1000);

    // iss
    const iss = payload.iss;
    if (typeof iss !== 'string' || iss.replace(/\/+$/, '') !== this.issuer) {
      return null;
    }

    // aud
    if (this.audiences.length > 0) {
      const aud = payload.aud;
      const audList = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud.filter((x): x is string => typeof x === 'string') : [];
      if (!audList.some((a) => this.audiences.includes(a))) {
        return null;
      }
    }

    // exp (required)
    const exp = payload.exp;
    if (typeof exp !== 'number' || !Number.isFinite(exp)) {
      return null;
    }
    if (exp + this.clockSkewSeconds < nowSec) {
      return null;
    }

    // nbf (optional)
    const nbf = payload.nbf;
    if (nbf !== undefined) {
      if (typeof nbf !== 'number' || !Number.isFinite(nbf)) return null;
      if (nbf - this.clockSkewSeconds > nowSec) return null;
    }

    // sub (required)
    const sub = payload.sub;
    if (typeof sub !== 'string' || sub.trim().length === 0) {
      return null;
    }

    const rawRole = payload[this.roleClaim];
    const role = typeof rawRole === 'string' && rawRole.length > 0 ? rawRole : 'oauth';
    const scopes = this.extractScopes(payload, rawRole);
    const rawOrg = payload[this.orgClaim];
    const orgId = typeof rawOrg === 'string' && rawOrg.length > 0 ? rawOrg : undefined;
    const clientId =
      typeof payload.client_id === 'string' && payload.client_id.length > 0
        ? payload.client_id
        : typeof payload.azp === 'string' && payload.azp.length > 0
          ? payload.azp
          : sub;

    return {
      principal: {
        actorId: sub,
        authMode: 'oauth',
        role,
        scopes,
        orgId,
      },
      expiresAt: Math.floor(exp),
      clientId,
      claims: payload,
    };
  }

  private extractScopes(payload: Record<string, unknown>, rawRole: unknown): Set<string> {
    const out = new Set<string>();
    const claimVal = payload[this.scopesClaim];
    if (typeof claimVal === 'string' && claimVal.trim().length > 0) {
      for (const s of claimVal.split(/\s+/)) {
        if (s) out.add(s);
      }
      return out;
    }
    if (Array.isArray(claimVal) && claimVal.length > 0) {
      for (const s of claimVal) {
        if (typeof s === 'string' && s.trim().length > 0) out.add(s.trim());
      }
      return out;
    }
    if (Array.isArray(payload.scp) && payload.scp.length > 0) {
      for (const s of payload.scp) {
        if (typeof s === 'string' && s.trim().length > 0) out.add(s.trim());
      }
      return out;
    }
    if (typeof payload.scp === 'string' && payload.scp.trim().length > 0) {
      for (const s of payload.scp.split(/\s+/)) {
        if (s) out.add(s);
      }
      return out;
    }
    if (isMcpRole(rawRole)) {
      for (const s of ROLE_TO_SCOPES[rawRole]) out.add(s);
    }
    return out;
  }

  private async resolveKey(kid: string | undefined, alg: string): Promise<KeyObject | null> {
    const now = Date.now();
    if (this.cachedKeys.length === 0 || now >= this.cacheExpiresAt) {
      await this.refreshJwks();
    }

    let jwk = this.findMatchingJwk(kid, alg);
    if (!jwk && kid) {
      // Refetch once on unknown kid to support key rotation.
      await this.refreshJwks();
      jwk = this.findMatchingJwk(kid, alg);
    }
    if (!jwk) return null;

    try {
      return createPublicKey({ key: jwk, format: 'jwk' });
    } catch {
      return null;
    }
  }

  private findMatchingJwk(
    kid: string | undefined,
    alg: string,
  ): JwkKey | undefined {
    return this.cachedKeys.find((k) => {
      if (k.use && k.use !== 'sig') return false;
      if (kid && k.kid !== kid) return false;
      if (k.alg && k.alg !== alg) return false;
      return true;
    });
  }

  private async resolveJwksUri(): Promise<string> {
    if (this.explicitJwksUri) return this.explicitJwksUri;
    if (this.cachedJwksUri) return this.cachedJwksUri;

    const discoveryUrl = `${this.issuer}/.well-known/openid-configuration`;
    try {
      const res = await fetch(discoveryUrl, { headers: { Accept: 'application/json' } });
      if (res.ok) {
        const doc = (await res.json()) as { jwks_uri?: unknown };
        if (typeof doc.jwks_uri === 'string' && doc.jwks_uri.length > 0) {
          this.cachedJwksUri = doc.jwks_uri;
          return doc.jwks_uri;
        }
      }
    } catch {
      // Fall back to default JWKS location below.
    }

    const fallback = `${this.issuer}/.well-known/jwks.json`;
    this.cachedJwksUri = fallback;
    return fallback;
  }

  private async refreshJwks(): Promise<void> {
    const uri = await this.resolveJwksUri();
    const doc = await this.jwksFetcher(uri);
    this.cachedKeys = doc.keys;
    this.cacheExpiresAt = Date.now() + this.cacheTtlMs;
  }
}
