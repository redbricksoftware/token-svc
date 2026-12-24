import { BadRequestException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Opaque, tamper-evident pagination cursor for the usage list endpoints.
 *
 * Wire format: `<base64url(JSON payload)>.<hex HMAC-SHA256 of the base64url body>`.
 * The signed payload embeds `orgId`, so a cursor minted for one org cannot be
 * replayed against another (defends against enumerating another tenant's events
 * by lifting a cursor). A tampered body or signature fails `timingSafeEqual`.
 */

interface UsageCursorPayload {
  orgId: string;
  // NOTE: occurredAt is stored at ms granularity (JS Date.toISOString() is ms-precise)
  // while Postgres stores timestamps at µs granularity. A boundary row whose
  // occurred_at has non-zero µs is compared with a cursor that has that value
  // truncated to ms, which can cause that row to be skipped on a page boundary.
  // This is accepted behaviour for admin list views (code review 2026-06-04 token-svc-13).
  // The id tiebreaker (ORDER BY occurred_at DESC, id DESC) mitigates duplicates
  // but does not eliminate the µs-boundary skip.
  // If exact pagination fidelity is required in future, encode the raw µs epoch
  // or use id as the sole tiebreaker.
  occurredAt: string; // ISO (ms precision — see note above)
  id: string;
}

function signingSecret(): string {
  const secret = process.env.CURSOR_SIGNING_SECRET;
  if (!secret) throw new Error('CURSOR_SIGNING_SECRET not configured');
  return secret;
}

function hmac(body: string): string {
  return createHmac('sha256', signingSecret()).update(body).digest('hex');
}

export function encodeUsageCursor(payload: UsageCursorPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${hmac(body)}`;
}

/** Returns the cursor's `{ occurredAt, id }` if it is valid AND bound to
 * `expectedOrgId`. Throws BadRequestException otherwise. */
export function decodeUsageCursor(cursor: string, expectedOrgId: string): { occurredAt: string; id: string } {
  const dot = cursor.lastIndexOf('.');
  if (dot <= 0) throw new BadRequestException('invalid cursor');
  const body = cursor.slice(0, dot);
  const sig = cursor.slice(dot + 1);

  const expectedSig = hmac(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new BadRequestException('invalid cursor');
  }

  let payload: UsageCursorPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as UsageCursorPayload;
  } catch {
    throw new BadRequestException('invalid cursor');
  }
  if (payload.orgId !== expectedOrgId) throw new BadRequestException('invalid cursor');
  return { occurredAt: payload.occurredAt, id: payload.id };
}
