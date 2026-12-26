import { parseWebhookTimestamp, signWebhookBody, verifyWebhookSignature } from './webhookSignature.js';

describe('webhookSignature', () => {
  it('signs and verifies webhook bodies using sha256= HMAC', () => {
    const body = '{"event":"ok"}';
    const sig = signWebhookBody(body, 'super-secret');
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(body, sig, 'super-secret')).toBe(true);
    expect(verifyWebhookSignature(body, 'sha256=wrong', 'super-secret')).toBe(false);
    expect(verifyWebhookSignature(body + ' ', sig, 'super-secret')).toBe(false);
  });

  it('fails closed on empty secret or empty header', () => {
    expect(() => signWebhookBody('body', '')).toThrow('secret must not be empty');
    expect(verifyWebhookSignature('body', '', 'secret')).toBe(false);
    expect(verifyWebhookSignature('body', 'sha256=abc', '')).toBe(false);
  });

  it('parses unix-epoch-seconds (9-11 digits) and ISO-8601 timestamps, rejecting invalid inputs', () => {
    expect(parseWebhookTimestamp('1700000000')).toBe(1700000000 * 1000);
    expect(parseWebhookTimestamp('  17000000000  ')).toBe(17000000000 * 1000);
    expect(parseWebhookTimestamp('2026-01-01T00:00:00.000Z')).toBe(Date.parse('2026-01-01T00:00:00.000Z'));
    expect(parseWebhookTimestamp('not-a-timestamp')).toBeNull();
  });
});
