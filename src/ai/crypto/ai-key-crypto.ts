import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM helper for encrypting AI provider API keys at rest in the
 * `ai_settings` table. The key comes from `AI_ENCRYPTION_KEY` (a 64-char
 * / 32-byte hex string). Unlike `eval-svc`, this module is strictly opt-in:
 * boot succeeds with `AI_ENCRYPTION_KEY` unset, and encryption/decryption
 * fails fast only when a DB-stored key is actually written or read.
 *
 * Wire format: `base64(iv[12]) : base64(tag[16]) : base64(ciphertext)`.
 */
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

function resolveKey(): Buffer {
  const hex = process.env.AI_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('AI_ENCRYPTION_KEY must be a 64-char (32-byte) hex string');
  }
  const buf = Buffer.from(hex, 'hex');
  if (buf.length !== KEY_BYTES) {
    throw new Error(`AI_ENCRYPTION_KEY must decode to exactly ${KEY_BYTES} bytes`);
  }
  return buf;
}

export function hasValidAiEncryptionKey(): boolean {
  const hex = process.env.AI_ENCRYPTION_KEY;
  return typeof hex === 'string' && /^[0-9a-fA-F]{64}$/.test(hex);
}

/**
 * Strict ciphertext-envelope detection: three canonical base64 segments where
 * segment 1 is a 12-byte IV and segment 2 is a 16-byte GCM auth tag.
 */
export function isEncryptedAiKey(value: string): boolean {
  const parts = value.split(':');
  if (parts.length !== 3) return false;
  const [ivB, tagB] = parts;
  const iv = Buffer.from(ivB, 'base64');
  const tag = Buffer.from(tagB, 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return false;
  return iv.toString('base64') === ivB && tag.toString('base64') === tagB;
}

export function encryptAiKey(plain: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', resolveKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), enc.toString('base64')].join(':');
}

export function encryptAiKeyForStorage(value: string | null): string | null {
  if (value === null || value === '') return value;
  return encryptAiKey(value);
}

export function decryptAiKey(stored: string): string {
  const parts = stored.split(':');
  if (parts.length !== 3) {
    throw new Error('ai-key-crypto: malformed ciphertext (expected iv:tag:ct)');
  }
  const [ivB, tagB, encB] = parts;
  const decipher = createDecipheriv('aes-256-gcm', resolveKey(), Buffer.from(ivB, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(encB, 'base64')), decipher.final()]).toString('utf8');
}
