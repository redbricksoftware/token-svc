import { generateKeyPairSync, sign as cryptoSign, type KeyObject, type webcrypto } from 'node:crypto';
import { JwksJwtVerifier, type JwkKey } from './jwks-jwt.verifier.js';

function signJwt(header: Record<string, unknown>, payload: Record<string, unknown>, privateKey: KeyObject, alg: 'RS256' | 'ES256' | 'EdDSA' = 'RS256'): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = Buffer.from(`${h}.${p}`, 'utf8');
  const sig =
    alg === 'ES256'
      ? cryptoSign('sha256', input, { key: privateKey, dsaEncoding: 'ieee-p1363' })
      : alg === 'EdDSA'
        ? cryptoSign(null, input, privateKey)
        : cryptoSign('sha256', input, privateKey);
  return `${h}.${p}.${sig.toString('base64url')}`;
}

describe('JwksJwtVerifier edge paths', () => {
  const { publicKey: rsaPub, privateKey: rsaPriv } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaJwk = { ...(rsaPub.export({ format: 'jwk' }) as webcrypto.JsonWebKey), kid: 'k1', alg: 'RS256', use: 'sig' } as JwkKey;
  const nowSec = Math.floor(Date.now() / 1000);

  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it('rejects malformed tokens, crit header, unsupported alg, missing audience, nbf in future, and missing sub/scopes', async () => {
    const v = new JwksJwtVerifier({
      issuer: 'https://issuer.example.com/',
      audience: 'https://api.example.com',
      jwksFetcher: async () => ({ keys: [rsaJwk] }),
    });

    expect(await v.verify('not-a-jwt')).toBeNull();
    expect(await v.verify('a..c')).toBeNull();
    expect(await v.verify('!@#.def.ghi')).toBeNull();
    expect(await v.verify(signJwt({ alg: 'RS256', crit: ['exp'], kid: 'k1' }, {}, rsaPriv))).toBeNull();
    expect(await v.verify(signJwt({ alg: 'HS256', kid: 'k1' }, {}, rsaPriv))).toBeNull();
    expect(
      await v.verify(signJwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://issuer.example.com', aud: 'https://api.example.com', exp: nowSec + 60, nbf: nowSec + 600, sub: 'u1', scope: 'token:org:read' }, rsaPriv)),
    ).toBeNull();
    expect(
      await v.verify(signJwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://issuer.example.com', aud: 'https://api.example.com', exp: nowSec + 60, sub: '  ', scope: 'token:org:read' }, rsaPriv)),
    ).toBeNull();
    expect(
      await v.verify(signJwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://issuer.example.com', aud: 'https://api.example.com', exp: nowSec + 60, sub: 'u1', scp: ['token:admin:read'] }, rsaPriv)),
    ).toMatchObject({ principal: { actorId: 'u1', scopes: new Set(['token:admin:read']) } });

    // scp as string
    expect(
      await v.verify(signJwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://issuer.example.com', aud: 'https://api.example.com', exp: nowSec + 60, sub: 'u2', scp: 'token:org:read token:admin:read' }, rsaPriv)),
    ).toMatchObject({ principal: { actorId: 'u2' } });

    // role fallback when no scope/scp claim
    expect(
      await v.verify(signJwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://issuer.example.com', aud: 'https://api.example.com', exp: nowSec + 60, sub: 'u3', role: 'viewer' }, rsaPriv)),
    ).toMatchObject({ principal: { role: 'viewer' } });

    // array audience + array scope + azp fallback
    expect(
      await v.verify(signJwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://issuer.example.com', aud: ['other', 'https://api.example.com'], exp: nowSec + 60, sub: 'u4', scope: ['token:org:read'], azp: 'azp-client' }, rsaPriv)),
    ).toMatchObject({ clientId: 'azp-client' });

    // allowMissingAudience: false fails closed
    const noAud = new JwksJwtVerifier({
      issuer: 'https://issuer.example.com',
      jwksFetcher: async () => ({ keys: [rsaJwk] }),
    });
    expect(
      await noAud.verify(signJwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://issuer.example.com', exp: nowSec + 60, sub: 'u1', scope: 'token:org:read' }, rsaPriv)),
    ).toBeNull();
  });

  it('uses OIDC discovery and defaultJwksFetcher with HTTPS/loopback enforcement and bounded reads', async () => {
    globalThis.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/.well-known/openid-configuration')) {
        return new Response(JSON.stringify({ jwks_uri: 'https://issuer.example.com/custom-jwks.json' }), { status: 200 });
      }
      return new Response(JSON.stringify({ keys: [rsaJwk] }), { status: 200, headers: { 'content-length': '100' } });
    }) as typeof fetch;

    const v = new JwksJwtVerifier({
      issuer: 'https://issuer.example.com',
      audience: 'https://api.example.com',
    });
    const token = signJwt(
      { alg: 'RS256', kid: 'k1' },
      { iss: 'https://issuer.example.com', aud: 'https://api.example.com', exp: nowSec + 60, sub: 'u1', scope: 'token:org:read' },
      rsaPriv,
    );
    expect((await v.verify(token))?.principal.actorId).toBe('u1');

    // Oversized JWKS document rejected
    globalThis.fetch = jest.fn(async () => new Response('{}', { status: 200, headers: { 'content-length': '9999999' } })) as typeof fetch;
    const vBig = new JwksJwtVerifier({
      issuer: 'https://issuer.example.com',
      jwksUri: 'https://issuer.example.com/jwks.json',
      audience: 'https://api.example.com',
    });
    await expect(vBig.verify(token)).rejects.toThrow('exceeds maximum allowed size');

    // HTTP non-loopback rejected
    const vHttp = new JwksJwtVerifier({
      issuer: 'http://evil.example.com',
      jwksUri: 'http://evil.example.com/jwks.json',
      audience: 'https://api.example.com',
    });
    await expect(vHttp.verify(token)).rejects.toThrow('must use HTTPS');

    // HTTP loopback allowed
    globalThis.fetch = jest.fn(async () => new Response(JSON.stringify({ keys: [rsaJwk] }), { status: 200 })) as typeof fetch;
    const vLoop = new JwksJwtVerifier({
      issuer: 'http://127.0.0.1:8080',
      jwksUri: 'http://127.0.0.1:8080/jwks.json',
      audience: 'https://api.example.com',
    });
    const loopTok = signJwt(
      { alg: 'RS256', kid: 'k1' },
      { iss: 'http://127.0.0.1:8080', aud: 'https://api.example.com', exp: nowSec + 60, sub: 'u1', scope: 'token:org:read' },
      rsaPriv,
    );
    expect((await vLoop.verify(loopTok))?.principal.actorId).toBe('u1');
  });
});
