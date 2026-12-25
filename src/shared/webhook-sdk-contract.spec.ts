import { verifyTokenSvcWebhook } from '@redbricksoftware/token-svc-sdk/webhooks';
import { signedWebhookHeaders } from './signed-webhook-headers.helper.js';

describe('signedWebhookHeaders ↔ @redbricksoftware/token-svc-sdk/webhooks contract', () => {
  const originalPrefix = process.env.WEBHOOK_HEADER_PREFIX;

  afterEach(() => {
    if (originalPrefix === undefined) {
      delete process.env.WEBHOOK_HEADER_PREFIX;
    } else {
      process.env.WEBHOOK_HEADER_PREFIX = originalPrefix;
    }
  });

  it('verifies default X-TokenSvc V2 headers with matching eventId and timestamp', () => {
    delete process.env.WEBHOOK_HEADER_PREFIX;
    const body = JSON.stringify({ event: 'credit.threshold', orgId: 'org-1' });
    const secret = 'whsec_contract_test_secret_1234';
    const headers = signedWebhookHeaders(body, secret, 'evt_abc');

    const res = verifyTokenSvcWebhook({ rawBody: body, headers, secret });
    expect(res.valid).toBe(true);
    if (res.valid) {
      expect(res.version).toBe('v2');
      expect(res.eventId).toBe('evt_abc');
      expect(res.timestamp).toBe(Number(headers['X-TokenSvc-Timestamp']));
    }
  });

  it('supports custom WEBHOOK_HEADER_PREFIX and rejects default prefix', () => {
    process.env.WEBHOOK_HEADER_PREFIX = 'X-AcmeBilling';
    const body = JSON.stringify({ ok: true });
    const secret = 'whsec_custom_prefix_secret';
    const headers = signedWebhookHeaders(body, secret, 'evt_custom');

    const good = verifyTokenSvcWebhook({ rawBody: body, headers, secret, headerPrefix: 'X-AcmeBilling' });
    expect(good.valid).toBe(true);

    const wrong = verifyTokenSvcWebhook({ rawBody: body, headers, secret });
    expect(wrong.valid).toBe(false);
  });

  it('falls back to legacy V1 only when allowLegacyV1 is true', () => {
    delete process.env.WEBHOOK_HEADER_PREFIX;
    const body = JSON.stringify({ legacy: true });
    const secret = 'whsec_legacy_test_secret';
    const headers = signedWebhookHeaders(body, secret, 'evt_legacy');
    delete headers['X-TokenSvc-Signature-V2'];

    const allowed = verifyTokenSvcWebhook({ rawBody: body, headers, secret, allowLegacyV1: true });
    expect(allowed).toEqual({ valid: true, version: 'v1', eventId: 'evt_legacy', timestamp: Number(headers['X-TokenSvc-Timestamp']) });

    const denied = verifyTokenSvcWebhook({ rawBody: body, headers, secret, allowLegacyV1: false });
    expect(denied.valid).toBe(false);
  });

  it('rejects tampered body, wrong secret, and stale timestamp', () => {
    delete process.env.WEBHOOK_HEADER_PREFIX;
    const body = JSON.stringify({ amount: '100' });
    const secret = 'whsec_tamper_test_secret';
    const headers = signedWebhookHeaders(body, secret, 'evt_tamper');
    const ts = Number(headers['X-TokenSvc-Timestamp']);

    expect(verifyTokenSvcWebhook({ rawBody: JSON.stringify({ amount: '999' }), headers, secret }).valid).toBe(false);
    expect(verifyTokenSvcWebhook({ rawBody: body, headers, secret: 'wrong-secret' }).valid).toBe(false);
    expect(verifyTokenSvcWebhook({ rawBody: body, headers, secret, nowSec: ts + 301, toleranceSec: 300 }).valid).toBe(false);
  });
});
