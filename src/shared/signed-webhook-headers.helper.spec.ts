import { createHmac } from 'node:crypto';
import { signedWebhookHeaders } from './signed-webhook-headers.helper.js';

describe('signedWebhookHeaders', () => {
  const hmac = (text: string): string => `sha256=${createHmac('sha256', 'secret').update(text).digest('hex')}`;
  afterEach(() => {
    jest.useRealTimers();
    delete process.env.WEBHOOK_HEADER_PREFIX;
  });

  it('defaults to X-TokenSvc prefix and signs timestamp + event id + body', () => {
    jest.useFakeTimers({ now: 1_800_000_000_999 });
    expect(signedWebhookHeaders('{"a":"ä"}', 'secret', 'event-1')).toEqual({
      'content-type': 'application/json',
      'X-TokenSvc-Signature': hmac('{"a":"ä"}'),
      'X-TokenSvc-Timestamp': '1800000000',
      'X-TokenSvc-Event-Id': 'event-1',
      'X-TokenSvc-Signature-V2': hmac('v2.1800000000.event-1.{"a":"ä"}'),
    });
  });

  it('honors WEBHOOK_HEADER_PREFIX override', () => {
    process.env.WEBHOOK_HEADER_PREFIX = 'X-Custom';
    jest.useFakeTimers({ now: 1_800_000_000_999 });
    const headers = signedWebhookHeaders('{"ok":true}', 'secret', 'ev-2');
    expect(headers['X-Custom-Event-Id']).toBe('ev-2');
    expect(headers['X-Custom-Signature-V2']).toBe(hmac('v2.1800000000.ev-2.{"ok":true}'));
  });
});
