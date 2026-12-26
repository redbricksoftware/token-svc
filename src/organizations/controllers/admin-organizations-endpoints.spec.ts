import { BadRequestException } from '@nestjs/common';
import { AdminOrganizationsController } from './admin-organizations.controller.js';

describe('AdminOrganizationsController (hierarchy & webhook & key endpoints)', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const org = {
    id: 'o1',
    name: 'Acme',
    alertWebhookUrl: 'https://a.test',
    alertWebhookSecret: 'secret',
    alertWebhookSecretEnc: null,
    alertEventFilter: null,
    billingWebhookUrl: 'https://b.test',
    billingWebhookSecret: null,
    billingWebhookSecretEnc: Buffer.from('enc'),
    emailRecipients: ['ops@acme.test'],
    billingExportDayOfMonth: 1,
    createdAt: now,
    updatedAt: now,
  };
  const key = {
    id: 'k1',
    orgId: 'o1',
    name: 'Runtime',
    keyPrefix: 'tok_live_abc',
    scope: 'org',
    lastUsedAt: now,
    revokedAt: null,
    createdAt: now,
  };

  it('covers hierarchy endpoints with and without OrgHierarchyService', async () => {
    const orgs = { get: jest.fn().mockResolvedValue(org), update: jest.fn().mockResolvedValue(org) };
    const apiKeys = {
      listByOrgId: jest.fn().mockResolvedValue([key]),
      issue: jest.fn().mockResolvedValue({ plaintext: 'tok_live_secret', record: key }),
      revoke: jest.fn().mockResolvedValue(undefined),
    };
    const hierarchy = {
      getTree: jest.fn().mockResolvedValue({ id: 'o1', children: [] }),
      listDescendants: jest.fn().mockResolvedValue([]),
      reparent: jest.fn().mockResolvedValue(org),
    };
    const ctrl = new AdminOrganizationsController(orgs as never, apiKeys as never, {} as never, {} as never, hierarchy as never);
    expect(await ctrl.getTree('o1')).toEqual({ id: 'o1', children: [] });
    expect((await ctrl.listDescendants('o1')).items).toEqual([]);
    expect((await ctrl.reparent('o1', { parentOrgId: null })).alertWebhookConfigured).toBe(true);

    const noH = new AdminOrganizationsController(orgs as never, apiKeys as never, {} as never, {} as never);
    await expect(noH.getTree('o1')).rejects.toBeInstanceOf(BadRequestException);
    await expect(noH.listDescendants('o1')).rejects.toBeInstanceOf(BadRequestException);
    await expect(noH.reparent('o1', { parentOrgId: null })).rejects.toBeInstanceOf(BadRequestException);

    // keys & webhooks
    expect((await ctrl.listKeys('o1')).items[0]).toMatchObject({ scope: 'ORG', lastUsedAt: now.toISOString() });
    expect((await ctrl.issueKey('o1', { name: 'Runtime' })).plaintext).toBe('tok_live_secret');
    expect(await ctrl.revokeKey('o1', 'k1')).toEqual({ revoked: true });
    expect(await ctrl.getWebhooks('o1')).toMatchObject({ alertWebhookConfigured: true, billingWebhookConfigured: true });
    expect((await ctrl.updateWebhooks('o1', {} as never)).billingWebhookConfigured).toBe(true);
  });
});
