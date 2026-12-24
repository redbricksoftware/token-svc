import { UnauthorizedException } from '@nestjs/common';
import jwt from 'jsonwebtoken';
import type { JwtPayload } from 'jsonwebtoken';
import { SignedUrlService } from './signed-url.service.js';

interface FakeRedis {
  set: jest.Mock<Promise<string>, [key: string, value: string, mode: string, ttl: number]>;
  exists: jest.Mock<Promise<number>, [key: string]>;
}

describe('SignedUrlService', () => {
  const TEST_KEY = 'test-jwt-signing-key-for-unit-tests';
  const claims = { exportRunId: 'export-123', orgId: 'org-456' };
  let service: SignedUrlService;
  let redis: FakeRedis;
  let originalKey: string | undefined;
  let originalTtl: string | undefined;

  beforeEach(() => {
    originalKey = process.env.EXPORT_URL_SIGNING_KEY;
    originalTtl = process.env.EXPORT_URL_TTL_SECONDS;
    process.env.EXPORT_URL_SIGNING_KEY = TEST_KEY;
    delete process.env.EXPORT_URL_TTL_SECONDS;
    redis = {
      set: jest.fn<Promise<string>, [key: string, value: string, mode: string, ttl: number]>().mockResolvedValue('OK'),
      exists: jest.fn<Promise<number>, [key: string]>().mockResolvedValue(0),
    };
    service = new SignedUrlService(redis as never);
  });

  afterEach(() => {
    if (originalKey === undefined) delete process.env.EXPORT_URL_SIGNING_KEY;
    else process.env.EXPORT_URL_SIGNING_KEY = originalKey;
    if (originalTtl === undefined) delete process.env.EXPORT_URL_TTL_SECONDS;
    else process.env.EXPORT_URL_TTL_SECONDS = originalTtl;
  });

  it('sign produces a JWT string and verify with same claims resolves', async () => {
    const token = service.sign(claims);
    expect(typeof token).toBe('string');
    expect(token.split('.')).toHaveLength(3);
    await expect(service.verify(token, claims)).resolves.toBeUndefined();
  });

  it('sign embeds a random jti', () => {
    const token = service.sign(claims);
    const decoded = jwt.decode(token) as JwtPayload;
    expect(typeof decoded.jti).toBe('string');
    expect((decoded.jti as string).length).toBeGreaterThan(10);
  });

  it('sign uses a short default TTL (300s) overridable via EXPORT_URL_TTL_SECONDS', () => {
    const token = service.sign(claims);
    const decoded = jwt.decode(token) as JwtPayload;
    const ttl = (decoded.exp as number) - (decoded.iat as number);
    expect(ttl).toBe(300);

    process.env.EXPORT_URL_TTL_SECONDS = '60';
    const token2 = service.sign(claims);
    const decoded2 = jwt.decode(token2) as JwtPayload;
    expect((decoded2.exp as number) - (decoded2.iat as number)).toBe(60);
  });

  it('tampered token throws UnauthorizedException', async () => {
    const token = service.sign(claims);
    const parts = token.split('.');
    const payload = parts[1];
    const mid = Math.floor(payload.length / 2);
    const flipped = payload[mid] === 'A' ? 'B' : 'A';
    parts[1] = payload.slice(0, mid) + flipped + payload.slice(mid + 1);
    await expect(service.verify(parts.join('.'), claims)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('verify with wrong exportRunId throws UnauthorizedException', async () => {
    const token = service.sign(claims);
    await expect(service.verify(token, { exportRunId: 'different-export', orgId: claims.orgId })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('expired token throws with expired/invalid in the message', async () => {
    const expired = jwt.sign(claims, TEST_KEY, { expiresIn: -1, algorithm: 'HS256' });
    await expect(service.verify(expired, claims)).rejects.toThrow(/expired|invalid/i);
  });

  it('verify rejects a token whose jti is in the revoked set', async () => {
    const token = service.sign(claims);
    redis.exists.mockResolvedValue(1); // jti present in revocation store
    await expect(service.verify(token, claims)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('revoke(jti) writes a revocation key with a TTL at least as long as the 7-day webhook token TTL (TOKSVC-SEC-001/BUG-006)', async () => {
    // A bare expect.any(Number) here would pass for the buggy 300s resign TTL
    // just as readily as the correct ~604800s — assert the concrete floor.
    const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60;
    await service.revoke('jti-abc');
    expect(redis.set).toHaveBeenCalledWith('export:revoked:jti-abc', '1', 'EX', expect.any(Number));
    const ttlArg = redis.set.mock.calls[0][3];
    expect(ttlArg).toBeGreaterThanOrEqual(SEVEN_DAYS_SECONDS);
  });

  it('signForWebhook mints a 7-day TTL token, and revoke() sets a marker that outlives it (TOKSVC-TEST-009)', async () => {
    const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60;
    const token = service.signForWebhook(claims);
    const decoded = jwt.decode(token) as JwtPayload;
    expect((decoded.exp as number) - (decoded.iat as number)).toBe(SEVEN_DAYS_SECONDS);

    await service.revoke(decoded.jti as string);
    const ttlArg = redis.set.mock.calls[0][3];
    // The revocation marker must not expire before the token it is meant to
    // block does — otherwise the revoked webhook URL silently becomes valid
    // again while the JWT itself is still unexpired.
    expect(ttlArg).toBeGreaterThanOrEqual(SEVEN_DAYS_SECONDS);
  });

  it('a revoked webhook-scoped URL stays rejected (regression guard for the 300s-marker-vs-7-day-token mismatch)', async () => {
    const token = service.signForWebhook(claims);
    const decoded = jwt.decode(token) as JwtPayload;
    await service.revoke(decoded.jti as string);
    redis.exists.mockResolvedValue(1); // marker still present (would be gone after 300s under the old bug)
    await expect(service.verify(token, claims)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('throws when EXPORT_URL_SIGNING_KEY is unset', async () => {
    delete process.env.EXPORT_URL_SIGNING_KEY;
    expect(() => service.sign(claims)).toThrow('EXPORT_URL_SIGNING_KEY not configured');
    await expect(service.verify('any.token.here', claims)).rejects.toThrow('EXPORT_URL_SIGNING_KEY not configured');
  });
});
