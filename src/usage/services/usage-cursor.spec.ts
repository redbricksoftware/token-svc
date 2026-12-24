import { BadRequestException } from '@nestjs/common';
import { decodeUsageCursor, encodeUsageCursor } from './usage-cursor.js';

describe('usage list cursor (HMAC-signed + org-bound)', () => {
  const SECRET = 'unit-test-cursor-signing-secret';
  const payload = { orgId: 'org-A', occurredAt: '2026-05-01T00:00:00.000Z', id: 'evt-1' };

  beforeEach(() => {
    process.env.CURSOR_SIGNING_SECRET = SECRET;
  });

  afterEach(() => {
    delete process.env.CURSOR_SIGNING_SECRET;
  });

  it('round-trips a valid cursor under the same org', () => {
    const cursor = encodeUsageCursor(payload);
    const decoded = decodeUsageCursor(cursor, 'org-A');
    expect(decoded).toEqual({ occurredAt: payload.occurredAt, id: payload.id });
  });

  it('rejects a cursor decoded under a different org (org-bound)', () => {
    const cursor = encodeUsageCursor(payload);
    expect(() => decodeUsageCursor(cursor, 'org-B')).toThrow(BadRequestException);
  });

  it('rejects a cursor with a tampered HMAC', () => {
    const cursor = encodeUsageCursor(payload);
    const [body] = cursor.split('.');
    const tampered = `${body}.deadbeef`;
    expect(() => decodeUsageCursor(tampered, 'org-A')).toThrow(BadRequestException);
  });

  it('rejects a cursor whose payload was mutated (signature no longer matches)', () => {
    const cursor = encodeUsageCursor(payload);
    const [, sig] = cursor.split('.');
    const forgedBody = Buffer.from(JSON.stringify({ ...payload, id: 'evt-2' })).toString('base64url');
    expect(() => decodeUsageCursor(`${forgedBody}.${sig}`, 'org-A')).toThrow(BadRequestException);
  });

  it('rejects a malformed cursor', () => {
    expect(() => decodeUsageCursor('not-a-valid-cursor', 'org-A')).toThrow(BadRequestException);
  });
});
