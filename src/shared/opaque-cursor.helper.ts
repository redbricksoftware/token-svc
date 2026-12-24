import { BadRequestException } from '@nestjs/common';

/**
 * TOKSVC-QUAL-008: shared encode/decode mechanics for opaque pagination
 * cursors. Previously each list endpoint hand-rolled its own cursor codec —
 * four+ divergent encodings for the same {items, nextCursor} concept
 * (usage-cursor.ts's HMAC-signed base64url, api-key.service.ts's bare ISO
 * string, cross-org-cost-summary.service.ts's unsigned base64url {o}, and
 * billing-export.service.ts's non-url-safe base64 {createdAt, id} with
 * hand-rolled UUID/date regex validation).
 *
 * This does NOT replace usage-cursor.ts's org-bound HMAC-signed cursor —
 * that is a deliberately STRONGER scheme (tamper-evident + org-bound) for a
 * multi-tenant usage-list endpoint where a forged cursor could otherwise be
 * used to probe another org's data. The endpoints consolidated onto this
 * shared helper are admin-only (AdminApiKeyGuard-gated, not tenant-scoped),
 * where an unsigned opaque cursor is the appropriate/proportionate choice —
 * a forged cursor there can only affect which page of already-admin-visible
 * data is returned, not cross a tenant boundary.
 */

/** Encode an arbitrary JSON-serializable payload as an opaque base64url cursor. */
export function encodeCursor<T extends object>(payload: T): string {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

/** Decode a base64url cursor. Returns null (never throws) on any malformed input. */
export function decodeCursor<T = unknown>(cursor: string): T | null {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

/**
 * Parse a bare ISO-timestamp cursor (the simplest of the pre-existing
 * schemes — used where the sole keyset column is `createdAt` and the
 * endpoint is admin-only, so no signing/org-binding is warranted).
 * Throws BadRequestException on an unparseable value.
 */
export function parseTimestampCursor(cursor: string): Date {
  const parsed = new Date(cursor);
  if (isNaN(parsed.getTime())) {
    throw new BadRequestException('invalid cursor');
  }
  return parsed;
}
