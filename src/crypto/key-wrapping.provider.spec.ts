import { randomBytes } from 'node:crypto';
import { LocalAesGcmKekProvider } from './key-wrapping.provider.js';

describe('LocalAesGcmKekProvider', () => {
  const origEnv = process.env;
  const k1 = randomBytes(32).toString('hex');
  const k2 = randomBytes(32).toString('hex');

  beforeEach(() => {
    process.env = { ...origEnv };
    delete process.env.TENANT_CRYPTO_KEK;
    delete process.env.TENANT_CRYPTO_KEK_ID;
    delete process.env.TENANT_CRYPTO_KEK_RING;
    delete process.env.TENANT_CRYPTO_ENABLED;
    process.env.NODE_ENV = 'test';
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('wraps and unwraps DEK using explicit kekHex and keyRing rotation', async () => {
    const p1 = new LocalAesGcmKekProvider({ kekHex: k1, kekId: 'v1' });
    const dek = randomBytes(32);
    const wrapped = await p1.wrap(dek);
    expect(wrapped.kekId).toBe('v1');
    expect(await p1.unwrap(wrapped.wrapped, 'v1')).toEqual(dek);

    const p2 = new LocalAesGcmKekProvider({ kekHex: k2, kekId: 'v2', keyRing: { v1: k1 } });
    expect(await p2.unwrap(wrapped.wrapped, 'v1')).toEqual(dek);
    const wrapped2 = await p2.wrap(dek);
    expect(wrapped2.kekId).toBe('v2');
    expect(await p2.unwrap(wrapped2.wrapped, 'v2')).toEqual(dek);
  });

  it('supports ring-only configuration and env-based TENANT_CRYPTO_KEK_RING parsing', async () => {
    process.env.TENANT_CRYPTO_KEK_RING = JSON.stringify({ r1: k1, r2: k2 });
    process.env.TENANT_CRYPTO_KEK_ID = 'r2';
    const p = new LocalAesGcmKekProvider();
    const dek = randomBytes(32);
    const w = await p.wrap(dek);
    expect(w.kekId).toBe('r2');
    expect(await p.unwrap(w.wrapped, 'r2')).toEqual(dek);

    delete process.env.TENANT_CRYPTO_KEK_ID;
    const pFirst = new LocalAesGcmKekProvider();
    expect((await pFirst.wrap(dek)).kekId).toBe('r1');
  });

  it('rejects malformed hex keys, malformed JSON ring, unknown kekId, and truncated payload', async () => {
    expect(() => new LocalAesGcmKekProvider({ kekHex: 'bad' })).toThrow('64-character hex');
    expect(() => new LocalAesGcmKekProvider({ keyRing: { bad: '1234' } })).toThrow('Invalid hex key');

    process.env.TENANT_CRYPTO_KEK_RING = '[]';
    expect(() => new LocalAesGcmKekProvider()).toThrow('must be a JSON object');

    process.env.TENANT_CRYPTO_KEK_RING = '{bad json';
    expect(() => new LocalAesGcmKekProvider()).toThrow('Invalid TENANT_CRYPTO_KEK_RING JSON');

    delete process.env.TENANT_CRYPTO_KEK_RING;
    const p = new LocalAesGcmKekProvider({ kekHex: k1, kekId: 'v1' });
    await expect(p.unwrap(Buffer.alloc(40), 'unknown')).rejects.toThrow("Unknown KEK 'unknown'");
    await expect(p.unwrap(Buffer.alloc(10), 'v1')).rejects.toThrow('Malformed wrapped DEK payload');
  });

  it('throws in production/staging when no KEK is set unless explicitly disabled', () => {
    process.env.NODE_ENV = 'production';
    expect(() => new LocalAesGcmKekProvider()).toThrow('TENANT_CRYPTO_KEK');

    process.env.TENANT_CRYPTO_ENABLED = 'false';
    expect(() => new LocalAesGcmKekProvider()).not.toThrow();
  });
});
