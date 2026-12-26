import { Logger } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const KEY_WRAPPING_PROVIDER = Symbol('KEY_WRAPPING_PROVIDER');

export interface WrappedKeyResult {
  wrapped: Buffer;
  kekId: string;
}

/**
 * Pluggable Key Encryption Key (KEK) provider for wrapping/unwrapping per-tenant DEKs.
 * Enterprise deployments can supply AWS KMS, GCP KMS, or HashiCorp Vault implementations
 * via NestJS DI (`KEY_WRAPPING_PROVIDER`).
 */
export interface KeyWrappingProvider {
  wrap(dek: Buffer): Promise<WrappedKeyResult>;
  unwrap(wrapped: Buffer, kekId: string): Promise<Buffer>;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEX_32_BYTES_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Local AES-256-GCM KEK wrapper supporting key rotation via `TENANT_CRYPTO_KEK_RING`
 * (JSON map `{ "kek-v1": "<64-hex>", "kek-v2": "<64-hex>" }`) and active key
 * `TENANT_CRYPTO_KEK` (or `TENANT_CRYPTO_KEK_ID`).
 *
 * Production/staging strictly require an explicit 32-byte hex key unless
 * `TENANT_CRYPTO_ENABLED=false`.
 */
export class LocalAesGcmKekProvider implements KeyWrappingProvider {
  private readonly logger = new Logger(LocalAesGcmKekProvider.name);
  private readonly activeKekId: string;
  private readonly keys = new Map<string, Buffer>();

  constructor(opts?: { kekHex?: string; kekId?: string; keyRing?: Record<string, string> }) {
    const ring = opts?.keyRing ?? parseKekRingEnv();
    for (const [id, hex] of Object.entries(ring)) {
      if (!HEX_32_BYTES_RE.test(hex)) {
        throw new Error(`Invalid hex key for kekId='${id}' in TENANT_CRYPTO_KEK_RING (expected 64 hex chars)`);
      }
      this.keys.set(id, Buffer.from(hex, 'hex'));
    }

    const activeHex = opts?.kekHex ?? process.env.TENANT_CRYPTO_KEK?.trim();
    const activeId = opts?.kekId ?? process.env.TENANT_CRYPTO_KEK_ID?.trim() ?? 'local-v1';

    if (activeHex) {
      if (!HEX_32_BYTES_RE.test(activeHex)) {
        throw new Error('TENANT_CRYPTO_KEK must be a 64-character hex string (32 bytes)');
      }
      this.keys.set(activeId, Buffer.from(activeHex, 'hex'));
      this.activeKekId = activeId;
      return;
    }

    if (this.keys.size > 0) {
      this.activeKekId = this.keys.has(activeId) ? activeId : [...this.keys.keys()][0];
      return;
    }

    const nodeEnv = process.env.NODE_ENV ?? 'development';
    const disabled = process.env.TENANT_CRYPTO_ENABLED === 'false';
    if ((nodeEnv === 'production' || nodeEnv === 'staging') && !disabled) {
      throw new Error(
        'FATAL: TENANT_CRYPTO_KEK (64-char hex) is required in production/staging for per-tenant envelope encryption.',
      );
    }

    // Deterministic dev/test fallback so local development and unit tests restart cleanly.
    const devSeed = process.env.ADMIN_BOOTSTRAP_KEY ?? 'token-svc-dev-ephemeral-tenant-kek';
    const derived = createHash('sha256').update(devSeed).digest();
    this.activeKekId = 'dev-fallback';
    this.keys.set(this.activeKekId, derived);
    this.logger.warn(
      'TENANT_CRYPTO_KEK is not set; using derived dev/test KEK. Set TENANT_CRYPTO_KEK in deployed environments.',
    );
  }

  async wrap(dek: Buffer): Promise<WrappedKeyResult> {
    const kek = this.keys.get(this.activeKekId);
    if (!kek) throw new Error(`Active KEK '${this.activeKekId}' is missing`);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', kek, iv);
    cipher.setAAD(Buffer.from(`kek:${this.activeKekId}`, 'utf8'));
    const enc = Buffer.concat([cipher.update(dek), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      wrapped: Buffer.concat([iv, tag, enc]),
      kekId: this.activeKekId,
    };
  }

  async unwrap(wrapped: Buffer, kekId: string): Promise<Buffer> {
    const kek = this.keys.get(kekId);
    if (!kek) {
      throw new Error(`Unknown KEK '${kekId}' — add it to TENANT_CRYPTO_KEK_RING to decrypt legacy tenant keys`);
    }
    if (wrapped.length < IV_BYTES + TAG_BYTES + 1) {
      throw new Error('Malformed wrapped DEK payload');
    }
    const iv = wrapped.subarray(0, IV_BYTES);
    const tag = wrapped.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = wrapped.subarray(IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', kek, iv);
    decipher.setAAD(Buffer.from(`kek:${kekId}`, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }
}

function parseKekRingEnv(): Record<string, string> {
  const raw = process.env.TENANT_CRYPTO_KEK_RING?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('must be a JSON object');
    }
    return parsed as Record<string, string>;
  } catch (err) {
    throw new Error(`Invalid TENANT_CRYPTO_KEK_RING JSON: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
}
