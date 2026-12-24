import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import jwt from 'jsonwebtoken';
import type { JwtPayload } from 'jsonwebtoken';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';

/**
 * Default download-URL lifetime for re-mintable (resign) URLs. Short by design —
 * callers can call the resign endpoint to get a fresh URL. Override with
 * EXPORT_URL_TTL_SECONDS.
 */
const DEFAULT_TTL_SECONDS = 300;

/**
 * TTL for URLs embedded in billing webhook payloads (token-svc-03-F2).
 *
 * The README and design spec document a 7-day window for the lineItemsUrl so
 * billing systems that process webhooks asynchronously (queued, retried, or
 * batched) can still fetch the CSV. Using the short 300s resign-URL TTL here
 * contradicts that contract — a batch processor that picks up the webhook 10
 * minutes after delivery finds an expired link with no way to resign (no admin
 * key). Set the webhook-embedded URL to 7 days; the resign endpoint still returns
 * short-lived URLs for interactive re-download.
 */
const WEBHOOK_LINE_ITEMS_URL_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

interface SignedUrlClaims {
  exportRunId: string;
  orgId: string;
}

@Injectable()
export class SignedUrlService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  private ttlSeconds(): number {
    return parsePositiveIntEnv('EXPORT_URL_TTL_SECONDS', DEFAULT_TTL_SECONDS);
  }

  /**
   * Returns the JWT string to embed as ?sig=<this>. Carries a random jti so a
   * specific URL can be revoked before its TTL elapses.
   *
   * @param ttlOverride - optional TTL in seconds; defaults to the resign-URL TTL
   *   (EXPORT_URL_TTL_SECONDS or 300s). Pass WEBHOOK_LINE_ITEMS_URL_TTL_SECONDS
   *   when signing a URL to embed in a billing webhook payload (token-svc-03-F2).
   */
  sign(claims: SignedUrlClaims, ttlOverride?: number): string {
    // Signs billing CSV download URLs only. Not a general-purpose JWT key.
    const key = process.env.EXPORT_URL_SIGNING_KEY;
    if (!key) throw new Error('EXPORT_URL_SIGNING_KEY not configured');
    const ttl = ttlOverride ?? this.ttlSeconds();
    return jwt.sign(claims, key, { expiresIn: ttl, algorithm: 'HS256', jwtid: randomUUID() });
  }

  /**
   * Sign a URL intended for embedding in an outbound billing webhook payload.
   * Uses a 7-day TTL so billing systems that process webhooks asynchronously
   * can still fetch the CSV after the default 300s resign-URL window (token-svc-03-F2).
   */
  signForWebhook(claims: SignedUrlClaims): string {
    return this.sign(claims, WEBHOOK_LINE_ITEMS_URL_TTL_SECONDS);
  }

  /**
   * Revoke a previously-issued URL by its jti.
   *
   * The revocation marker's TTL must outlive the LONGEST-lived token that could
   * ever carry this jti — using the short resign-URL TTL here previously let a
   * revoked 7-day webhook-embedded URL (`signForWebhook`) become valid again
   * after ~5 minutes once the marker expired, while the JWT itself was still
   * unexpired (TOKSVC-SEC-001/BUG-006/ARCH-004). `sign()` is only ever called
   * with `this.ttlSeconds()` (resign) or `WEBHOOK_LINE_ITEMS_URL_TTL_SECONDS`
   * (webhook), so the max of the two is the true upper bound; the marker
   * self-expires after that, so the revoked set still cannot grow unbounded.
   */
  async revoke(jti: string): Promise<void> {
    const ttl = Math.max(this.ttlSeconds(), WEBHOOK_LINE_ITEMS_URL_TTL_SECONDS);
    await this.redis.set(`export:revoked:${jti}`, '1', 'EX', ttl);
  }

  /** Rejects (UnauthorizedException) if the JWT is invalid, expired, has wrong
   * claims, or its jti has been revoked. */
  async verify(token: string, expected: SignedUrlClaims): Promise<void> {
    const key = process.env.EXPORT_URL_SIGNING_KEY;
    if (!key) throw new Error('EXPORT_URL_SIGNING_KEY not configured');
    let decoded: JwtPayload | string;
    try {
      decoded = jwt.verify(token, key, { algorithms: ['HS256'] });
    } catch (err) {
      throw new UnauthorizedException(`signed url invalid: ${(err as Error).message}`);
    }
    if (typeof decoded === 'string') throw new UnauthorizedException('signed url malformed');
    if (decoded.exportRunId !== expected.exportRunId || decoded.orgId !== expected.orgId) {
      throw new UnauthorizedException('signed url claim mismatch');
    }
    if (decoded.jti) {
      const revoked = await this.redis.exists(`export:revoked:${decoded.jti}`);
      if (revoked) throw new UnauthorizedException('signed url revoked');
    }
  }
}
