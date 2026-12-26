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
  unknownKidRefreshCooldownMs?: number;
  allowMissingAudience?: boolean;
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

const EXPECTED_EC_CRV: Readonly<Record<string, string>> = {
  ES256: 'P-256',
  ES384: 'P-384',
  ES512: 'P-521',
};

const DEFAULT_CLOCK_SKEW_SECONDS = 30;
const MAX_CLOCK_SKEW_SECONDS = 300;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_UNKNOWN_KID_COOLDOWN_MS = 30_000;
const MAX_JWKS_BYTES = 256 * 1024;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function assertAllowedJwksUrl(uri: string): void {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error('Invalid JWKS or OIDC discovery URL');
  }
  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  ) {
    throw new Error('JWKS and OIDC discovery URLs must use HTTPS');
  }
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const contentLength = res.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    if (Number(contentLength.trim()) > maxBytes) {
      throw new Error('Response body exceeds maximum allowed size');
    }
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('Response body exceeds maximum allowed size');
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel('too-large').catch(() => undefined);
          throw new Error('Response body exceeds maximum allowed size');
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!BASE64URL_RE.test(segment)) return null;
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function defaultJwksFetcher(uri: string): Promise<JwksDocument> {
  assertAllowedJwksUrl(uri);
  const res = await fetch(uri, {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) {
    throw new Error(`JWKS fetch failed with status ${res.status}`);
  }
  const rawText = await readBoundedText(res, MAX_JWKS_BYTES);
  const body = JSON.parse(rawText) as unknown;
  if (!body || typeof body !== 'object' || !Array.isArray((body as JwksDocument).keys)) {
    throw new Error('Invalid JWKS document');
  }
  return body as JwksDocument;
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
  private readonly unknownKidRefreshCooldownMs: number;
  private readonly allowMissingAudience: boolean;
  private readonly jwksFetcher: (uri: string) => Promise<JwksDocument>;

  private cachedJwksUri: string | null = null;
  private cachedKeys: JwkKey[] = [];
  private cacheExpiresAt = 0;
  private lastForcedRefreshAt = 0;
  private inFlightRefresh: Promise<void> | null = null;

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
    const rawSkew = config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    this.clockSkewSeconds = Number.isFinite(rawSkew)
      ? Math.min(MAX_CLOCK_SKEW_SECONDS, Math.max(0, rawSkew))
      : DEFAULT_CLOCK_SKEW_SECONDS;
    this.cacheTtlMs = config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.unknownKidRefreshCooldownMs =
      config.unknownKidRefreshCooldownMs ?? DEFAULT_UNKNOWN_KID_COOLDOWN_MS;
    this.allowMissingAudience = config.allowMissingAudience ?? false;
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
    if ('crit' in header && header.crit !== undefined) return null;

    const alg = header.alg;
    if (typeof alg !== 'string' || !ALLOWED_ALGS.has(alg)) {
      return null;
    }

    const kid = typeof header.kid === 'string' ? header.kid : undefined;
    const keyObj = await this.resolveKey(kid, alg);
    if (!keyObj) return null;

    if (!BASE64URL_RE.test(sigB64)) return null;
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

    // aud (fail closed when unconfigured unless opted out)
    if (this.audiences.length === 0) {
      if (!this.allowMissingAudience) return null;
    } else {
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
    if (exp + this.clockSkewSeconds <= nowSec) {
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
    const actorId = sub.trim();

    const rawRole = payload[this.roleClaim];
    const role = typeof rawRole === 'string' && rawRole.length > 0 ? rawRole : 'oauth';
    const scopes = this.extractScopes(payload, rawRole);
    if (scopes.size === 0) {
      return null;
    }
    const rawOrg = payload[this.orgClaim];
    const orgId = typeof rawOrg === 'string' && rawOrg.length > 0 ? rawOrg : undefined;
    const clientId =
      typeof payload.client_id === 'string' && payload.client_id.length > 0
        ? payload.client_id
        : typeof payload.azp === 'string' && payload.azp.length > 0
          ? payload.azp
          : actorId;

    return {
      principal: {
        actorId,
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
    const hasPrimaryClaim = Object.prototype.hasOwnProperty.call(payload, this.scopesClaim);
    const claimVal = payload[this.scopesClaim];
    if (hasPrimaryClaim) {
      if (typeof claimVal === 'string') {
        for (const s of claimVal.split(/\s+/)) {
          if (s) out.add(s);
        }
        return out;
      }
      if (Array.isArray(claimVal)) {
        for (const s of claimVal) {
          if (typeof s === 'string' && s.trim().length > 0) out.add(s.trim());
        }
        return out;
      }
      return out;
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'scp')) {
      if (Array.isArray(payload.scp)) {
        for (const s of payload.scp) {
          if (typeof s === 'string' && s.trim().length > 0) out.add(s.trim());
        }
      } else if (typeof payload.scp === 'string') {
        for (const s of payload.scp.split(/\s+/)) {
          if (s) out.add(s);
        }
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
      const checkMs = Date.now();
      const canForceRefresh =
        this.lastForcedRefreshAt === 0 ||
        checkMs - this.lastForcedRefreshAt >= this.unknownKidRefreshCooldownMs;
      if (canForceRefresh) {
        this.lastForcedRefreshAt = checkMs;
        await this.refreshJwks();
        jwk = this.findMatchingJwk(kid, alg);
      }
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
      if (Array.isArray(k.key_ops) && !k.key_ops.includes('verify')) return false;
      if (kid && k.kid !== kid) return false;
      if (k.alg && k.alg !== alg) return false;
      if (alg.startsWith('RS') && k.kty !== 'RSA') return false;
      if (alg.startsWith('ES')) {
        if (k.kty !== 'EC') return false;
        const expectedCrv = EXPECTED_EC_CRV[alg];
        if (expectedCrv && k.crv !== expectedCrv) return false;
      }
      if (alg === 'EdDSA') {
        if (k.kty !== 'OKP') return false;
        if (k.crv !== 'Ed25519' && k.crv !== 'Ed448') return false;
      }
      return true;
    });
  }

  private async resolveJwksUri(): Promise<string> {
    if (this.explicitJwksUri) return this.explicitJwksUri;
    if (this.cachedJwksUri) return this.cachedJwksUri;

    const discoveryUrl = `${this.issuer}/.well-known/openid-configuration`;
    try {
      assertAllowedJwksUrl(discoveryUrl);
      const res = await fetch(discoveryUrl, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        const rawText = await readBoundedText(res, MAX_JWKS_BYTES);
        const doc = JSON.parse(rawText) as { jwks_uri?: unknown };
        if (typeof doc.jwks_uri === 'string' && doc.jwks_uri.length > 0) {
          assertAllowedJwksUrl(doc.jwks_uri);
          this.cachedJwksUri = doc.jwks_uri;
          return doc.jwks_uri;
        }
      }
    } catch {
      // Fall back to default JWKS location below without permanently caching transient failure.
    }

    return `${this.issuer}/.well-known/jwks.json`;
  }

  private async refreshJwks(): Promise<void> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }
    const promise = (async () => {
      const uri = await this.resolveJwksUri();
      const doc = await this.jwksFetcher(uri);
      this.cachedKeys = Array.isArray(doc.keys) ? doc.keys : [];
      this.cacheExpiresAt = Date.now() + this.cacheTtlMs;
    })();
    this.inFlightRefresh = promise;
    try {
      await promise;
    } finally {
      this.inFlightRefresh = null;
    }
  }
}
