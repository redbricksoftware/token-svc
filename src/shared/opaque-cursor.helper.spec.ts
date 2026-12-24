import { BadRequestException } from '@nestjs/common';
import { decodeCursor, encodeCursor, parseTimestampCursor } from './opaque-cursor.helper.js';

describe('opaque-cursor.helper (TOKSVC-QUAL-008)', () => {
  describe('encodeCursor / decodeCursor', () => {
    it('round-trips an arbitrary JSON payload', () => {
      const payload = { createdAt: '2026-01-01T00:00:00.000Z', id: 'abc-123' };
      const cursor = encodeCursor(payload);
      expect(decodeCursor(cursor)).toEqual(payload);
    });

    it('produces a URL-safe string (no +, /, or = padding)', () => {
      // Pick a payload likely to produce +/= in plain base64.
      const cursor = encodeCursor({ o: '????' });
      expect(cursor).not.toMatch(/[+/=]/);
    });

    it('decodeCursor returns null (never throws) for malformed input', () => {
      expect(decodeCursor('not-valid-base64url-json')).toBeNull();
      expect(decodeCursor('')).toBeNull();
    });

    it('decodeCursor returns null for base64url-valid-but-non-JSON content', () => {
      const notJson = Buffer.from('plain text, not json').toString('base64url');
      expect(decodeCursor(notJson)).toBeNull();
    });
  });

  describe('parseTimestampCursor', () => {
    it('parses a valid ISO timestamp', () => {
      const d = parseTimestampCursor('2026-01-01T00:00:00.000Z');
      expect(d.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    });

    it('throws BadRequestException for an unparseable value', () => {
      expect(() => parseTimestampCursor('not-a-date')).toThrow(BadRequestException);
      expect(() => parseTimestampCursor('not-a-date')).toThrow(/invalid cursor/);
    });
  });
});
