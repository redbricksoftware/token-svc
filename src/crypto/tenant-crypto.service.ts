import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { OrgEncryptionKeyStatusDTO } from '@redbricksoftware/token-svc-sdk/types';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { EntityManager, Repository } from 'typeorm';
import { KEY_WRAPPING_PROVIDER, type KeyWrappingProvider } from './key-wrapping.provider.js';
import { OrgEncryptionKey } from './org-encryption-key.entity.js';

const IV_BYTES = 12;
const TAG_BYTES = 16;
const DEK_BYTES = 32;
const DEK_CACHE_TTL_MS = 60_000;

interface CachedDek {
  dek: Buffer;
  keyVersion: number;
  expiresAtMs: number;
}

/**
 * Envelope encryption service issuing a unique 256-bit DEK per tenant org.
 *
 * Every secret is encrypted with AES-256-GCM and AAD = `${orgId}:${aadContext}`
 * so cross-tenant or cross-column ciphertext transplantation fails GCM authentication.
 */
@Injectable()
export class TenantCryptoService {
  private readonly dekCache = new Map<string, CachedDek>();

  constructor(
    @InjectRepository(OrgEncryptionKey) private readonly keyRepo: Repository<OrgEncryptionKey>,
    @Inject(KEY_WRAPPING_PROVIDER) private readonly kekProvider: KeyWrappingProvider,
  ) {}

  async ensureOrgKey(orgId: string, em?: EntityManager): Promise<OrgEncryptionKey> {
    const repo = em ? em.getRepository(OrgEncryptionKey) : this.keyRepo;
    const existing = await repo.findOne({ where: { orgId } });
    if (existing) return existing;

    const dek = randomBytes(DEK_BYTES);
    const { wrapped, kekId } = await this.kekProvider.wrap(dek);
    const created = repo.create({
      orgId,
      keyVersion: 1,
      wrappedDek: wrapped,
      kekId,
      status: 'active',
      rotatedAt: null,
    });
    const saved = await repo.save(created);
    this.dekCache.set(orgId, {
      dek,
      keyVersion: saved.keyVersion,
      expiresAtMs: Date.now() + DEK_CACHE_TTL_MS,
    });
    return saved;
  }

  private async resolveDek(orgId: string): Promise<{ dek: Buffer; keyVersion: number }> {
    const cached = this.dekCache.get(orgId);
    if (cached && cached.expiresAtMs > Date.now()) {
      return { dek: cached.dek, keyVersion: cached.keyVersion };
    }
    const row = await this.ensureOrgKey(orgId);
    if (row.status === 'shredded' || !row.wrappedDek || row.wrappedDek.length === 0) {
      throw new Error(`Encryption key for organization ${orgId} has been shredded`);
    }
    const dek = await this.kekProvider.unwrap(row.wrappedDek, row.kekId);
    this.dekCache.set(orgId, {
      dek,
      keyVersion: row.keyVersion,
      expiresAtMs: Date.now() + DEK_CACHE_TTL_MS,
    });
    return { dek, keyVersion: row.keyVersion };
  }

  /**
   * Binary wire format: [4-byte BE keyVersion][12-byte IV][16-byte authTag][ciphertext].
   */
  async encryptForOrg(orgId: string, aadContext: string, plaintext: string): Promise<Buffer> {
    const { dek, keyVersion } = await this.resolveDek(orgId);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    cipher.setAAD(Buffer.from(`${orgId}:${aadContext}`, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const versionBuf = Buffer.alloc(4);
    versionBuf.writeUInt32BE(keyVersion, 0);
    return Buffer.concat([versionBuf, iv, tag, ciphertext]);
  }

  async decryptForOrg(orgId: string, aadContext: string, payload: Buffer): Promise<string> {
    if (payload.length < 4 + IV_BYTES + TAG_BYTES) {
      throw new Error('Malformed encrypted payload');
    }
    const { dek } = await this.resolveDek(orgId);
    const iv = payload.subarray(4, 4 + IV_BYTES);
    const tag = payload.subarray(4 + IV_BYTES, 4 + IV_BYTES + TAG_BYTES);
    const ciphertext = payload.subarray(4 + IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', dek, iv);
    decipher.setAAD(Buffer.from(`${orgId}:${aadContext}`, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }

  /** Encrypts platform-level global records (e.g. global billing targets) directly under the KEK. */
  async encryptGlobal(aadContext: string, plaintext: string): Promise<Buffer> {
    const { wrapped, kekId } = await this.kekProvider.wrap(Buffer.from(plaintext, 'utf8'));
    return Buffer.from(
      JSON.stringify({ aadContext, kekId, wrapped: wrapped.toString('base64') }),
      'utf8',
    );
  }

  async decryptGlobal(aadContext: string, payload: Buffer): Promise<string> {
    const parsed = JSON.parse(payload.toString('utf8')) as {
      aadContext: string;
      kekId: string;
      wrapped: string;
    };
    if (parsed.aadContext !== aadContext) {
      throw new Error('Global ciphertext AAD mismatch');
    }
    const plain = await this.kekProvider.unwrap(Buffer.from(parsed.wrapped, 'base64'), parsed.kekId);
    return plain.toString('utf8');
  }

  async getOrgKeyStatus(orgId: string): Promise<OrgEncryptionKeyStatusDTO> {
    const row = await this.keyRepo.findOne({ where: { orgId } });
    if (!row) throw new NotFoundException(`No encryption key found for organization ${orgId}`);
    return {
      orgId: row.orgId,
      keyVersion: row.keyVersion,
      kekId: row.kekId,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      rotatedAt: row.rotatedAt ? row.rotatedAt.toISOString() : null,
    };
  }

  /**
   * Re-wraps the org's DEK with the active KEK (zero-downtime KEK rotation without
   * breaking decryption of existing tenant-encrypted rows).
   */
  async rotateOrgKey(orgId: string): Promise<OrgEncryptionKeyStatusDTO> {
    const row = await this.ensureOrgKey(orgId);
    if (row.status === 'shredded') {
      throw new Error(`Cannot rotate a shredded encryption key for organization ${orgId}`);
    }
    const dek = await this.kekProvider.unwrap(row.wrappedDek, row.kekId);
    const { wrapped, kekId } = await this.kekProvider.wrap(dek);
    row.wrappedDek = wrapped;
    row.kekId = kekId;
    row.keyVersion += 1;
    row.status = 'active';
    row.rotatedAt = new Date();
    const saved = await this.keyRepo.save(row);
    this.dekCache.delete(orgId);
    return {
      orgId: saved.orgId,
      keyVersion: saved.keyVersion,
      kekId: saved.kekId,
      status: saved.status,
      createdAt: saved.createdAt.toISOString(),
      rotatedAt: saved.rotatedAt ? saved.rotatedAt.toISOString() : null,
    };
  }

  /** Crypto-shreds an organization's DEK, permanently rendering its encrypted secrets unreadable. */
  async shredOrgKey(orgId: string): Promise<OrgEncryptionKeyStatusDTO> {
    const row = await this.keyRepo.findOne({ where: { orgId } });
    if (!row) throw new NotFoundException(`No encryption key found for organization ${orgId}`);
    row.wrappedDek = Buffer.alloc(0);
    row.status = 'shredded';
    row.rotatedAt = new Date();
    const saved = await this.keyRepo.save(row);
    this.dekCache.delete(orgId);
    return {
      orgId: saved.orgId,
      keyVersion: saved.keyVersion,
      kekId: saved.kekId,
      status: saved.status,
      createdAt: saved.createdAt.toISOString(),
      rotatedAt: saved.rotatedAt ? saved.rotatedAt.toISOString() : null,
    };
  }
}
