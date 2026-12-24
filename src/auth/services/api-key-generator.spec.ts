import { generateApiKey, splitApiKey } from './api-key-generator.js';

describe('api-key-generator', () => {
  it('generates org keys with correct prefix', () => {
    const { plaintext, prefix } = generateApiKey('org');
    expect(plaintext.startsWith('tok_live_')).toBe(true);
    expect(prefix.length).toBe(16);
    expect(plaintext.startsWith(prefix)).toBe(true);
  });
  it('generates admin keys with correct prefix', () => {
    const { plaintext } = generateApiKey('admin');
    expect(plaintext.startsWith('tok_admin_')).toBe(true);
  });
  it('generated keys are unique', () => {
    expect(generateApiKey('org').plaintext).not.toBe(generateApiKey('org').plaintext);
  });
  it('splitApiKey returns prefix matching generation', () => {
    const { plaintext, prefix } = generateApiKey('org');
    expect(splitApiKey(plaintext)).toBe(prefix);
  });
  // AUTH-10: generateApiKey must reuse splitApiKey (no duplicate slice logic)
  it('generateApiKey prefix equals splitApiKey(plaintext) — no duplicate slice', () => {
    for (const scope of ['org', 'admin'] as const) {
      const { plaintext, prefix } = generateApiKey(scope);
      expect(prefix).toBe(splitApiKey(plaintext));
      expect(prefix.length).toBe(16);
    }
  });
  // AUTH-2: confirm prefix length is 16 chars (not legacy 12-char)
  it('prefix is exactly 16 characters for both scopes', () => {
    expect(generateApiKey('org').prefix.length).toBe(16);
    expect(generateApiKey('admin').prefix.length).toBe(16);
  });
});
