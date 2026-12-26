import { markOneTimePlaintext, redactSecretString, sanitizeMcpOutput } from './mcp-output-sanitizer.js';

describe('mcp-output-sanitizer', () => {
  it('redacts secret field names recursively regardless of casing', () => {
    const input = {
      id: 'org-1',
      webhookSecret: 'whsec_1234567890abcdef',
      nested: {
        apiKey: 'secret-value',
        keyHash: '$2b$10$hashvalue',
        keyDigest: 'deadbeef',
        authSecret: 'super-secret',
        signingSecret: 'sig-secret',
        password: 'pw',
        privateKey: 'pem',
        accessToken: 'at',
        refreshToken: 'rt',
        plaintext: 'tok_live_hidden',
        keepMe: 'visible',
      },
      emptySecret: null,
    };

    const out = sanitizeMcpOutput(input);
    expect(out.id).toBe('org-1');
    expect(out.webhookSecret).toBe('[REDACTED]');
    expect(out.nested.apiKey).toBe('[REDACTED]');
    expect(out.nested.keyHash).toBe('[REDACTED]');
    expect(out.nested.keyDigest).toBe('[REDACTED]');
    expect(out.nested.authSecret).toBe('[REDACTED]');
    expect(out.nested.signingSecret).toBe('[REDACTED]');
    expect(out.nested.password).toBe('[REDACTED]');
    expect(out.nested.privateKey).toBe('[REDACTED]');
    expect(out.nested.accessToken).toBe('[REDACTED]');
    expect(out.nested.refreshToken).toBe('[REDACTED]');
    expect(out.nested.plaintext).toBe('[REDACTED]');
    expect(out.nested.keepMe).toBe('visible');
    expect(out.emptySecret).toBeNull();
  });

  it('scrubs known secret token patterns inside strings', () => {
    expect(
      redactSecretString(
        'admin=tok_admin_abc123 live=tok_live_xyz789 eval=eval_mcp_999 openai=sk-1234567890abcdef auth=Bearer my.jwt.token',
      ),
    ).toBe('admin=[REDACTED] live=[REDACTED] eval=[REDACTED] openai=[REDACTED] auth=Bearer [REDACTED]');
  });

  it('converts bigint to string and handles circular references safely', () => {
    const obj: Record<string, unknown> = {
      amount: 12345678901234567890n,
      at: new Date('2026-12-25T00:00:00.000Z'),
    };
    obj.self = obj;
    const out = sanitizeMcpOutput(obj) as Record<string, unknown>;
    expect(out.amount).toBe('12345678901234567890');
    expect(out.at).toBe('2026-12-25T00:00:00.000Z');
    expect(out.self).toBe('[CIRCULAR]');
  });

  it('allows ONLY top-level plaintext when marked with ALLOW_ONE_TIME_PLAINTEXT', () => {
    const payload = markOneTimePlaintext({
      id: 'key-1',
      plaintext: 'tok_live_onetime_secret',
      secret: 'still-redacted',
      nested: {
        plaintext: 'nested-must-redact',
        note: 'leaked tok_admin_never_show',
      },
    });

    const out = sanitizeMcpOutput(payload);
    expect(out.plaintext).toBe('tok_live_onetime_secret');
    expect(out.secret).toBe('[REDACTED]');
    expect(out.nested.plaintext).toBe('[REDACTED]');
    expect(out.nested.note).toBe('leaked [REDACTED]');
  });

  it('normalizes snake_case/hyphenated secret keys, preserves shared non-circular DAG refs, and handles non-plain objects', () => {
    const sharedLeaf = { label: 'shared', api_key: 'sk_live_secret1234', tokensIn: 100 };
    class FakeEntity {
      webhook_secret = 'whsec_entity123';
      authorization = 'Bearer my.jwt.tok';
      note = 'stripe=sk_test_abcdef123456 wh=whsec_abcdef123456 basic=Basic dXNlcjpwYXNz';
    }
    const input = {
      first: sharedLeaf,
      second: sharedLeaf,
      entity: new FakeEntity(),
      err: new Error('failed with tok_admin_secret999'),
      buf: Buffer.from('abc'),
      map: new Map([['x-admin-key', 'secret-val']]),
      set: new Set(['rk_live_1234567890', 'ok']),
      nestedPlaintextBypassAttempt: markOneTimePlaintext({
        plaintext: { nestedSecret: 'must-redact' } as unknown as string,
      }),
    };

    const out = sanitizeMcpOutput(input) as Record<string, unknown>;
    // DAG shared references MUST NOT be corrupted into [CIRCULAR]
    expect(out.first).toEqual({ label: 'shared', api_key: '[REDACTED]', tokensIn: 100 });
    expect(out.second).toEqual({ label: 'shared', api_key: '[REDACTED]', tokensIn: 100 });

    const ent = out.entity as Record<string, unknown>;
    expect(ent.webhook_secret).toBe('[REDACTED]');
    expect(ent.authorization).toBe('[REDACTED]');
    expect(ent.note).toBe('stripe=[REDACTED] wh=[REDACTED] basic=Basic [REDACTED]');

    expect(out.err).toEqual({ name: 'Error', message: 'failed with [REDACTED]' });
    expect(out.buf).toBe('[BINARY]');
    expect(out.map).toEqual({ 'x-admin-key': '[REDACTED]' });
    expect(out.set).toEqual(['[REDACTED]', 'ok']);
  });
});
