import { ForbiddenException } from '@nestjs/common';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { CreditGateService } from '../services/credit-gate.service.js';
import { OrgCreditController } from './org-credit.controller.js';

describe('OrgCreditController', () => {
  const verdict = {
    configured: true,
    canProceed: true,
    blockedBy: null,
    boundWindow: null,
    billingMode: BillingModeENUM.PREPAID,
    allotmentCredits: 100n,
    grantedCredits: 100n,
    spentCredits: 10n,
    heldCredits: 0n,
    remainingCredits: 90n,
    overageCapCredits: null,
    effectiveLimitCredits: 100n,
  };

  it('rejects cross-org reads by org key', async () => {
    const gate = { creditVerdict: jest.fn() } as unknown as CreditGateService;
    const ctrl = new OrgCreditController(gate);
    await expect(
      ctrl.balance('org-1', { orgId: 'org-2', apiKey: { id: 'k1', scope: 'org' } } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows self-read (case-insensitive) and admin reads', async () => {
    const gate = { creditVerdict: jest.fn().mockResolvedValue(verdict) } as unknown as CreditGateService;
    const ctrl = new OrgCreditController(gate);

    const selfRes = await ctrl.balance('ORG-1', { orgId: 'org-1', apiKey: { id: 'k1', scope: 'org' } } as never);
    expect(selfRes.remainingCredits).toBe('90');

    const adminRes = await ctrl.balance('org-1', { apiKey: { id: 'ak', scope: 'admin' } } as never);
    expect(adminRes.canProceed).toBe(true);
  });
});
