import { ConflictException, NotFoundException } from '@nestjs/common';
import { OrgBillingModeENUM, OrgCreditPoolModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { Repository } from 'typeorm';
import type { TenantCryptoService } from '../../crypto/tenant-crypto.service.js';
import { Organization } from '../entities/organization.entity.js';
import { UpdateOrgDto } from '../dto/update-org.dto.js';
import type { OrgHierarchyService } from './org-hierarchy.service.js';
import { OrganizationsService } from './organizations.service.js';

describe('OrganizationsService', () => {
  const ORG = '00000000-0000-0000-0000-0000000000b1';
  const OTHER_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  let repo: {
    findOne: jest.Mock;
    find: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  let service: OrganizationsService;

  beforeEach(() => {
    repo = {
      findOne: jest.fn().mockResolvedValue({
        id: ORG,
        name: 'Test Org',
        parentOrgId: null,
        billingMode: OrgBillingModeENUM.INDEPENDENT,
        creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
      }),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((d: unknown) => d),
      save: jest.fn(async (d: unknown) => d),
      update: jest.fn().mockResolvedValue(undefined),
      manager: { transaction: jest.fn(async (fn: (em: unknown) => Promise<unknown>) => fn({})) },
    };
    service = new OrganizationsService(repo as unknown as Repository<Organization>);
  });

  it('does NOT pass id to repo.update when dto contains an id field (BOC-2)', async () => {
    const dto = { id: OTHER_ID, name: 'Renamed' } as UpdateOrgDto & { id?: string };
    await service.update(ORG, dto);
    const [whereClause, updatePayload] = repo.update.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(updatePayload).not.toHaveProperty('id');
    expect(whereClause).toEqual({ id: ORG });
  });

  it('does NOT pass currency to repo.update (currency is immutable post-creation, BOC-2)', async () => {
    const dto = { currency: 'EUR', name: 'Renamed' } as UpdateOrgDto;
    await service.update(ORG, dto);
    const [, updatePayload] = repo.update.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(updatePayload).not.toHaveProperty('currency');
  });

  it('treats an empty payload as a no-op (does not call repo.update → no UpdateValuesMissingError 500) (token-svc-06-F1)', async () => {
    const result = await service.update(ORG, { currency: 'EUR' } as UpdateOrgDto);
    expect(repo.update).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: ORG, name: 'Test Org' });
  });

  it('create uses hierarchy and tenantCrypto when provided, or repo fallback without hierarchy', async () => {
    const hierarchy = { createOrganization: jest.fn().mockResolvedValue({ id: ORG, name: 'Via Hierarchy' }) } as unknown as OrgHierarchyService;
    const crypto = { ensureOrgKey: jest.fn().mockResolvedValue(undefined) } as unknown as TenantCryptoService;
    const svc = new OrganizationsService(repo as unknown as Repository<Organization>, hierarchy, crypto);

    const created = await svc.create({ name: 'Via Hierarchy' });
    expect(created.id).toBe(ORG);
    expect(crypto.ensureOrgKey).toHaveBeenCalledWith(ORG);

    await expect(service.create({ id: ORG, name: 'Dup' })).rejects.toBeInstanceOf(ConflictException);
    repo.findOne.mockResolvedValueOnce(null);
    const fresh = await service.create({ id: 'new-org', name: 'Fresh' });
    expect(fresh).toEqual({ id: 'new-org', name: 'Fresh' });
  });

  it('list paginates with timestamp cursor and nextCursor', async () => {
    const d1 = new Date('2026-02-02T00:00:00.000Z');
    const d2 = new Date('2026-02-01T00:00:00.000Z');
    repo.find.mockResolvedValueOnce([{ id: '1', createdAt: d1 }, { id: '2', createdAt: d2 }]);
    const page = await service.list({ limit: 1, cursor: '2026-02-03T00:00:00.000Z' });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe(d1.toISOString());

    repo.find.mockResolvedValueOnce([{ id: '1', createdAt: d1 }]);
    const last = await service.list({ limit: 5 });
    expect(last.nextCursor).toBeNull();
  });

  it('get throws 404 when org missing', async () => {
    repo.findOne.mockResolvedValueOnce(null);
    await expect(service.get('missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('update encrypts/clears webhook secrets, validates root modes, and recomputes subtree when mode changes', async () => {
    const hierarchy = { recomputeSubtreeMetadata: jest.fn().mockResolvedValue(undefined) } as unknown as OrgHierarchyService;
    const crypto = {
      encryptForOrg: jest.fn().mockResolvedValue('enc:secret'),
      decryptForOrg: jest.fn().mockResolvedValue('plain:secret'),
    } as unknown as TenantCryptoService;
    const svc = new OrganizationsService(repo as unknown as Repository<Organization>, hierarchy, crypto);

    await svc.update(ORG, { alertWebhookSecret: 's1', billingWebhookSecret: '' });
    expect(crypto.encryptForOrg).toHaveBeenCalledWith(ORG, 'organizations.alert_webhook_secret', 's1');
    expect(repo.update).toHaveBeenCalledWith(
      { id: ORG },
      expect.objectContaining({
        alertWebhookSecretEnc: 'enc:secret',
        alertWebhookSecret: null,
        billingWebhookSecretEnc: null,
        billingWebhookSecret: null,
      }),
    );

    await svc.update(ORG, { alertWebhookSecret: null, billingWebhookSecret: 'b1' });
    expect(crypto.encryptForOrg).toHaveBeenCalledWith(ORG, 'organizations.billing_webhook_secret', 'b1');

    await expect(svc.update(ORG, { billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT })).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.update(ORG, { creditPoolMode: OrgCreditPoolModeENUM.SHARED_WITH_PARENT })).rejects.toBeInstanceOf(ConflictException);

    repo.findOne.mockResolvedValue({
      id: 'child',
      parentOrgId: ORG,
      billingMode: OrgBillingModeENUM.INDEPENDENT,
      creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
    });
    await svc.update('child', { billingMode: OrgBillingModeENUM.ROLL_UP_TO_PARENT });
    expect(hierarchy.recomputeSubtreeMetadata).toHaveBeenCalledTimes(1);

    const org = { id: ORG, alertWebhookSecretEnc: Buffer.from('enc:1'), alertWebhookSecret: 'plain:1', billingWebhookSecretEnc: null, billingWebhookSecret: 'plain:b' } as unknown as Organization;
    expect(await svc.resolveWebhookSecret(org, 'alert')).toBe('plain:secret');
    expect(await svc.resolveWebhookSecret(org, 'billing')).toBe('plain:b');
    expect(await svc.resolveWebhookSecret({ id: ORG } as Organization, 'alert')).toBeNull();
  });
});
