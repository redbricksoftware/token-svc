import { generateKeyPairSync, sign as cryptoSign, type KeyObject, type webcrypto } from 'node:crypto';
import { JwksJwtVerifier, type JwkKey, type JwksDocument } from './jwks-jwt.verifier.js';

function base64urlJson(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: KeyObject,
  alg: string,
): string {
  const h = base64urlJson({ typ: 'JWT', ...header, alg });
  const p = base64urlJson(payload);
  const input = Buffer.from(`${h}.${p}`, 'utf8');

  let sig: Buffer;
  if (alg.startsWith('ES')) {
    const hash = alg === 'ES256' ? 'sha256' : alg === 'ES384' ? 'sha384' : 'sha512';
    sig = cryptoSign(hash, input, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  } else if (alg.startsWith('RS')) {
    const hash = alg === 'RS256' ? 'sha256' : alg === 'RS384' ? 'sha384' : 'sha512';
    sig = cryptoSign(hash, input, privateKey);
  } else {
    sig = cryptoSign(null, input, privateKey);
  }
  return `${h}.${p}.${sig.toString('base64url')}`;
}

function publicJwk(pub: KeyObject, kid: string, alg: string): JwkKey {
  return {
    ...(pub.export({ format: 'jwk' }) as webcrypto.JsonWebKey),
    kid,
    alg,
    use: 'sig',
  };
}

describe('JwksJwtVerifier', () => {
  const issuer = 'https://auth.example.com';
  const audience = 'https://token-svc.example.com/v1/mcp';
  const nowSec = Math.floor(Date.now() / 1000);

  it('verifies RS256 token and extracts scopes and orgId', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwks: JwksDocument = { keys: [publicJwk(publicKey, 'rsa-1', 'RS256')] };
    const verifier = new JwksJwtVerifier({
      issuer,
      jwksUri: `${issuer}/jwks`,
      audience,
      jwksFetcher: async () => jwks,
    });

    const token = signJwt(
      { kid: 'rsa-1' },
      {
        iss: issuer,
        aud: audience,
        sub: 'user-rsa-1',
        exp: nowSec + 300,
        scope: 'token:admin:read token:admin:write',
        org_id: 'org-123',
      },
      privateKey,
      'RS256',
    );

    const res = await verifier.verify(token);
    expect(res).not.toBeNull();
    expect(res!.principal.actorId).toBe('user-rsa-1');
    expect(res!.principal.authMode).toBe('oauth');
    expect(res!.principal.orgId).toBe('org-123');
    expect([...res!.principal.scopes].sort()).toEqual(['token:admin:read', 'token:admin:write']);
  });

  it('verifies ES256 token with IEEE P1363 signature and role expansion', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwks: JwksDocument = { keys: [publicJwk(publicKey, 'ec-1', 'ES256')] };
    const verifier = new JwksJwtVerifier({
      issuer,
      jwksUri: `${issuer}/jwks`,
      audience,
      jwksFetcher: async () => jwks,
    });

    const token = signJwt(
      { kid: 'ec-1' },
      {
        iss: issuer,
        aud: ['other', audience],
        sub: 'user-ec-1',
        exp: nowSec + 300,
        role: 'operator',
      },
      privateKey,
      'ES256',
    );

    const res = await verifier.verify(token);
    expect(res).not.toBeNull();
    expect(res!.principal.role).toBe('operator');
    expect([...res!.principal.scopes].sort()).toEqual(['token:admin:read', 'token:admin:write']);
  });

  it('verifies EdDSA (Ed25519) token and scp array claim', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const jwks: JwksDocument = { keys: [publicJwk(publicKey, 'ed-1', 'EdDSA')] };
    const verifier = new JwksJwtVerifier({
      issuer,
      jwksUri: `${issuer}/jwks`,
      audience,
      jwksFetcher: async () => jwks,
    });

    const token = signJwt(
      { kid: 'ed-1' },
      {
        iss: issuer,
        aud: audience,
        sub: 'svc-ed-1',
        exp: nowSec + 300,
        scp: ['token:org:read'],
        org_id: 'org-ed',
      },
      privateKey,
      'EdDSA',
    );

    const res = await verifier.verify(token);
    expect(res).not.toBeNull();
    expect(res!.principal.actorId).toBe('svc-ed-1');
    expect(res!.principal.orgId).toBe('org-ed');
    expect([...res!.principal.scopes]).toEqual(['token:org:read']);
  });

  it('rejects disallowed algorithms (none, HS256)', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const verifier = new JwksJwtVerifier({
      issuer,
      jwksUri: `${issuer}/jwks`,
      audience,
      jwksFetcher: async () => ({ keys: [publicJwk(publicKey, 'ed-1', 'EdDSA')] }),
    });

    const noneToken = `${base64urlJson({ alg: 'none' })}.${base64urlJson({ iss: issuer, aud: audience, sub: 'x', exp: nowSec + 300 })}.sig`;
    expect(await verifier.verify(noneToken)).toBeNull();

    const hsToken = signJwt({ kid: 'ed-1' }, { iss: issuer, aud: audience, sub: 'x', exp: nowSec + 300 }, privateKey, 'HS256');
    expect(await verifier.verify(hsToken)).toBeNull();
  });

  it('rejects wrong issuer, wrong audience, expired token, and future nbf', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const verifier = new JwksJwtVerifier({
      issuer,
      jwksUri: `${issuer}/jwks`,
      audience,
      jwksFetcher: async () => ({ keys: [publicJwk(publicKey, 'ed-1', 'EdDSA')] }),
    });

    expect(
      await verifier.verify(signJwt({ kid: 'ed-1' }, { iss: 'https://evil.example', aud: audience, sub: 'u', exp: nowSec + 300 }, privateKey, 'EdDSA')),
    ).toBeNull();
    expect(
      await verifier.verify(signJwt({ kid: 'ed-1' }, { iss: issuer, aud: 'https://wrong.example', sub: 'u', exp: nowSec + 300 }, privateKey, 'EdDSA')),
    ).toBeNull();
    expect(
      await verifier.verify(signJwt({ kid: 'ed-1' }, { iss: issuer, aud: audience, sub: 'u', exp: nowSec - 120 }, privateKey, 'EdDSA')),
    ).toBeNull();
    expect(
      await verifier.verify(signJwt({ kid: 'ed-1' }, { iss: issuer, aud: audience, sub: 'u', exp: nowSec + 300, nbf: nowSec + 120 }, privateKey, 'EdDSA')),
    ).toBeNull();
  });

  it('refetches JWKS once on unknown kid for key rotation', async () => {
    const first = generateKeyPairSync('ed25519');
    const second = generateKeyPairSync('ed25519');
    let fetchCount = 0;
    const jwksFetcher = jest.fn(async (): Promise<JwksDocument> => {
      fetchCount++;
      if (fetchCount === 1) {
        return { keys: [publicJwk(first.publicKey, 'kid-1', 'EdDSA')] };
      }
      return { keys: [publicJwk(first.publicKey, 'kid-1', 'EdDSA'), publicJwk(second.publicKey, 'kid-2', 'EdDSA')] };
    });

    const verifier = new JwksJwtVerifier({
      issuer,
      jwksUri: `${issuer}/jwks`,
      audience,
      jwksFetcher,
    });

    const t1 = signJwt({ kid: 'kid-1' }, { iss: issuer, aud: audience, sub: 'u1', exp: nowSec + 300, role: 'viewer' }, first.privateKey, 'EdDSA');
    expect((await verifier.verify(t1))?.principal.actorId).toBe('u1');
    expect(jwksFetcher).toHaveBeenCalledTimes(1);

    const t2 = signJwt({ kid: 'kid-2' }, { iss: issuer, aud: audience, sub: 'u2', exp: nowSec + 300, role: 'viewer' }, second.privateKey, 'EdDSA');
    expect((await verifier.verify(t2))?.principal.actorId).toBe('u2');
    expect(jwksFetcher).toHaveBeenCalledTimes(2);
  });

  it('rejects crit header, empty scope fallback, missing audience, exp boundary, enc/mismatched keys, and throttles unknown kid', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ec384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const sigJwk = publicJwk(rsa.publicKey, 'rsa-1', 'RS256');
    const encJwk = { ...publicJwk(rsa.publicKey, 'enc-1', 'RS256'), use: 'enc' };
    const nvJwk = { ...publicJwk(rsa.publicKey, 'nv-1', 'RS256'), key_ops: ['encrypt'] };
    const wrongCrvJwk: JwkKey = {
      ...(ec384.publicKey.export({ format: 'jwk' }) as webcrypto.JsonWebKey),
      kid: 'ec-wrong',
    };

    const jwksFetcher = jest.fn(async (): Promise<JwksDocument> => ({
      keys: [sigJwk, encJwk, nvJwk, wrongCrvJwk],
    }));

    const verifier = new JwksJwtVerifier({
      issuer,
      jwksUri: `${issuer}/jwks`,
      audience,
      unknownKidRefreshCooldownMs: 60_000,
      jwksFetcher,
    });

    // crit header rejected
    expect(
      await verifier.verify(
        signJwt({ kid: 'rsa-1', crit: ['exp'] }, { iss: issuer, aud: audience, sub: 'u', scope: 'token:admin:read', exp: nowSec + 300 }, rsa.privateKey, 'RS256'),
      ),
    ).toBeNull();

    // explicit empty scope does NOT fall back to role
    expect(
      await verifier.verify(
        signJwt({ kid: 'rsa-1' }, { iss: issuer, aud: audience, sub: 'u', scope: '', role: 'billing_admin', exp: nowSec + 300 }, rsa.privateKey, 'RS256'),
      ),
    ).toBeNull();

    // enc key, non-verify key_ops, and wrong EC curve rejected
    expect(
      await verifier.verify(
        signJwt({ kid: 'enc-1' }, { iss: issuer, aud: audience, sub: 'u', scope: 'token:admin:read', exp: nowSec + 300 }, rsa.privateKey, 'RS256'),
      ),
    ).toBeNull();
    expect(
      await verifier.verify(
        signJwt({ kid: 'nv-1' }, { iss: issuer, aud: audience, sub: 'u', scope: 'token:admin:read', exp: nowSec + 300 }, rsa.privateKey, 'RS256'),
      ),
    ).toBeNull();
    expect(
      await verifier.verify(
        signJwt({ kid: 'ec-wrong' }, { iss: issuer, aud: audience, sub: 'u', scope: 'token:admin:read', exp: nowSec + 300 }, ec384.privateKey, 'ES256'),
      ),
    ).toBeNull();

    // unconfigured audience fails closed
    const noAudVerifier = new JwksJwtVerifier({
      issuer,
      jwksUri: `${issuer}/jwks`,
      jwksFetcher,
    });
    expect(
      await noAudVerifier.verify(
        signJwt({ kid: 'rsa-1' }, { iss: issuer, sub: 'u', scope: 'token:admin:read', exp: nowSec + 300 }, rsa.privateKey, 'RS256'),
      ),
    ).toBeNull();

    // unknown-kid cooldown prevents refresh storm (after earlier forced refresh on enc-1, subsequent unknown kids are throttled)
    const callsBefore = jwksFetcher.mock.calls.length;
    await verifier.verify(
      signJwt({ kid: 'missing-1' }, { iss: issuer, aud: audience, sub: 'u', scope: 'token:admin:read', exp: nowSec + 300 }, rsa.privateKey, 'RS256'),
    );
    await verifier.verify(
      signJwt({ kid: 'missing-2' }, { iss: issuer, aud: audience, sub: 'u', scope: 'token:admin:read', exp: nowSec + 300 }, rsa.privateKey, 'RS256'),
    );
    expect(jwksFetcher).toHaveBeenCalledTimes(callsBefore);
  });
});
