import { decryptAiKey, encryptAiKey, encryptAiKeyForStorage, hasValidAiEncryptionKey, isEncryptedAiKey } from './ai-key-crypto.js';

describe('ai-key-crypto', () => {
  const ORIGINAL = process.env.AI_ENCRYPTION_KEY;
  const VALID_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  beforeEach(() => {
    process.env.AI_ENCRYPTION_KEY = VALID_KEY;
  });

  afterAll(() => {
    if (ORIGINAL === undefined) delete process.env.AI_ENCRYPTION_KEY;
    else process.env.AI_ENCRYPTION_KEY = ORIGINAL;
  });

  it('round-trips a plaintext API key via AES-256-GCM', () => {
    const enc = encryptAiKey('sk-ant-api03-super-secret');
    expect(enc).not.toContain('sk-ant');
    expect(isEncryptedAiKey(enc)).toBe(true);
    expect(decryptAiKey(enc)).toBe('sk-ant-api03-super-secret');
  });

  it('produces distinct ciphertexts for the same plaintext (random IV)', () => {
    const a = encryptAiKey('sk-same');
    const b = encryptAiKey('sk-same');
    expect(a).not.toBe(b);
  });

  it('passes null and empty string through unchanged in encryptAiKeyForStorage', () => {
    expect(encryptAiKeyForStorage(null)).toBeNull();
    expect(encryptAiKeyForStorage('')).toBe('');
  });

  it('rejects non-envelope strings containing colons in isEncryptedAiKey', () => {
    expect(isEncryptedAiKey('foo:bar:baz')).toBe(false);
    expect(isEncryptedAiKey('not-encrypted')).toBe(false);
  });

  it('fails fast when AI_ENCRYPTION_KEY is missing or malformed hex', () => {
    delete process.env.AI_ENCRYPTION_KEY;
    expect(hasValidAiEncryptionKey()).toBe(false);
    expect(() => encryptAiKey('sk-secret')).toThrow(/AI_ENCRYPTION_KEY/);

    process.env.AI_ENCRYPTION_KEY = 'z'.repeat(64);
    expect(hasValidAiEncryptionKey()).toBe(false);
    expect(() => encryptAiKey('sk-secret')).toThrow(/AI_ENCRYPTION_KEY/);
  });

  it('throws on malformed ciphertext on decrypt', () => {
    expect(() => decryptAiKey('bad')).toThrow(/malformed ciphertext/);
  });
});
