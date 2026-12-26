import { ForbiddenException } from '@nestjs/common';
import type { RequestWithApiAuth } from '../auth/guards/auth-context.helper.js';
import type { TenantCryptoService } from './tenant-crypto.service.js';
import { OrgEncryptionKeyController } from './org-encryption-key.controller.js';

describe('OrgEncryptionKeyController', () => {
  const status = { orgId: 'org-1', keyVersion: 2, kekId: 'v1', rotatedAt: null };

  it('enforces org scope match for single_org keys and allows subtree/admin', async () => {
    const crypto = {
      getOrgKeyStatus: jest.fn().mockResolvedValue(status),
      rotateOrgKey: jest.fn().mockResolvedValue(status),
    } as unknown as TenantCryptoService;
    const ctrl = new OrgEncryptionKeyController(crypto);

    const other = { apiKey: { id: 'k1', scope: 'org', scopeMode: 'single_org' }, orgId: 'org-2' } as unknown as RequestWithApiAuth;
    await expect(ctrl.getStatus('org-1', other)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(ctrl.rotate('org-1', other)).rejects.toBeInstanceOf(ForbiddenException);

    const self = { apiKey: { id: 'k1', scope: 'org', scopeMode: 'single_org' }, orgId: 'org-1' } as unknown as RequestWithApiAuth;
    expect(await ctrl.getStatus('ORG-1', self)).toEqual(status);

    const sub = { apiKey: { id: 'k1', scope: 'org', scopeMode: 'org_subtree' }, orgId: 'root' } as unknown as RequestWithApiAuth;
    expect(await ctrl.rotate('org-1', sub)).toEqual(status);
  });
});
