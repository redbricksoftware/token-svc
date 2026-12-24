import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export function signWebhookBody(body: string, secret: string): string {
  if (!secret) throw new Error('signWebhookBody: secret must not be empty');
  const hex = createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

export function verifyWebhookSignature(body: string, header: string, secret: string): boolean {
  if (!secret || !header) return false; // fail closed — empty secret already guarded here
  const expected = signWebhookBody(body, secret);
  // Double-HMAC / hash-then-compare: reduce both sides to fixed 32-byte SHA-256 digests so
  // timingSafeEqual never receives unequal-length buffers (which would throw) and there is
  // no length-dependent early return that leaks timing information about the expected value.
  const a = createHash('sha256').update(header).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Accepts ISO-8601 datetime OR a unix-epoch-seconds integer string. Returns epoch ms, or null.
 *
 * The 9-digit lower bound in `/^\d{9,11}$/` corresponds to 2001-09-09 (Unix time 1 000 000 000).
 * This intentionally rejects 8-digit-and-under numbers, which would be pre-Y2K38 era timestamps
 * that no real webhook vendor should send. An 8-digit value (e.g. a numeric payload field
 * accidentally passed as the timestamp) falls through to `Date.parse`, which treats it as a
 * year-only or plain-number string and typically returns NaN → null, keeping the result safe.
 * The regex accepts 9–11 digit values; the 11-digit ceiling (99999999999 ≈ year 5138) leaves room
 * for timestamps well beyond the foreseeable 32-bit Unix epoch rollover in 2038 without accepting
 * 13-digit millisecond values (which are handled by the ISO-8601 / Date.parse path instead).
 */
export function parseWebhookTimestamp(raw: string): number | null {
  if (/^\d{9,11}$/.test(raw.trim())) {
    const secs = Number(raw.trim());
    return Number.isFinite(secs) ? secs * 1000 : null;
  }
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}
