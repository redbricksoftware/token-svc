import { describe, expect, it, jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import type { Repository } from 'typeorm';
import { LocalAesGcmKekProvider } from './key-wrapping.provider.js';
import type { OrgEncryptionKey } from './org-encryption-key.entity.js';
import { TenantCryptoService } from './tenant-crypto.service.js';

function makeInMemoryKeyRepo() {
  const store = new Map<string, OrgEncryptionKey>();
  const repo = {
    findOne: jest.fn(async ({ where }: { where: { orgId: string } }) => store.get(where.orgId) ?? null),
    create: jest.fn((data: Partial<OrgEncryptionKey>) => ({
      ...data,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    }) as OrgEncryptionKey),
    save: jest.fn(async (entity: OrgEncryptionKey) => {
      const saved = { ...entity, createdAt: entity.createdAt ?? new Date() };
      store.set(saved.orgId, saved);
      return saved;
    }),
  } as unknown as Repository<OrgEncryptionKey>;
  return { repo, store };
}

describe('TenantCryptoService', () => {
  const kek1 = randomBytes(32).toString('hex');
  const kek2 = randomBytes(32).toString('hex');

  it('encrypts and decrypts per-tenant secrets and rejects cross-org AAD tampering', async () => {
    const { repo } = makeInMemoryKeyRepo();
    const svc = new TenantCryptoService(repo, new LocalAesGcmKekProvider({ kekHex: kek1, kekId: 'k1' }));

    const ctA = await svc.encryptForOrg('org-a', 'organizations.alert_webhook_secret', 'whsec_secret_a');
    expect(await svc.decryptForOrg('org-a', 'organizations.alert_webhook_secret', ctA)).toBe('whsec_secret_a');

    // Cross-tenant decrypt MUST fail GCM authentication.
    await expect(svc.decryptForOrg('org-b', 'organizations.alert_webhook_secret', ctA)).rejects.toThrow();
    // Cross-column decrypt for same tenant MUST fail AAD authentication.
    await expect(svc.decryptForOrg('org-a', 'organizations.billing_webhook_secret', ctA)).rejects.toThrow();
  });

  it('rotates DEK wrapping cleanly across KEK versions and preserves existing ciphertexts', async () => {
    const { repo } = makeInMemoryKeyRepo();
    const svcV1 = new TenantCryptoService(repo, new LocalAesGcmKekProvider({ kekHex: kek1, kekId: 'k1' }));
    const ct = await svcV1.encryptForOrg('org-1', 'billing_targets.config', '{"apiKey":"sk_live"}');

    const svcV2 = new TenantCryptoService(
      repo,
      new LocalAesGcmKekProvider({ kekHex: kek2, kekId: 'k2', keyRing: { k1: kek1, k2: kek2 } }),
    );
    const status = await svcV2.rotateOrgKey('org-1');
    expect(status.keyVersion).toBe(2);
    expect(status.kekId).toBe('k2');
    expect(await svcV2.decryptForOrg('org-1', 'billing_targets.config', ct)).toBe('{"apiKey":"sk_live"}');
  });

  it('permanently blocks decryption after crypto-shredding', async () => {
    const { repo } = makeInMemoryKeyRepo();
    const svc = new TenantCryptoService(repo, new LocalAesGcmKekProvider({ kekHex: kek1, kekId: 'k1' }));
    const ct = await svc.encryptForOrg('org-shred', 'organizations.alert_webhook_secret', 'whsec_gone');
    const shredded = await svc.shredOrgKey('org-shred');
    expect(shredded.status).toBe('shredded');
    await expect(svc.decryptForOrg('org-shred', 'organizations.alert_webhook_secret', ct)).rejects.toThrow(/shredded/i);
  });
});
