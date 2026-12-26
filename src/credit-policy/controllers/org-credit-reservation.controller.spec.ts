import { ForbiddenException } from '@nestjs/common';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { RequestWithApiAuth } from '../../auth/guards/auth-context.helper.js';
import type { CreditReservationService } from '../services/credit-reservation.service.js';
import { OrgCreditReservationController } from './org-credit-reservation.controller.js';

describe('OrgCreditReservationController', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const baseRes = {
    configured: true,
    canProceed: true,
    reservationId: 'res-1',
    blockedBy: null,
    boundWindow: null,
    billingMode: BillingModeENUM.PREPAID,
    allotmentCredits: 100n,
    grantedCredits: 100n,
    spentCredits: 10n,
    heldCredits: 5n,
    remainingCredits: 85n,
    overageCapCredits: null,
    effectiveLimitCredits: 100n,
    expiresAt: now,
    leaseTtlMs: 30_000,
    outagePolicy: 'fail_closed',
  };

  function setup() {
    const svc = {
      reserve: jest.fn().mockResolvedValue(baseRes),
      release: jest.fn().mockResolvedValue({ released: true }),
      consume: jest.fn().mockResolvedValue({ consumed: true }),
      extend: jest.fn().mockResolvedValue({ extended: true, expiresAt: now }),
      acquireLease: jest.fn().mockResolvedValue(baseRes),
      renewLease: jest.fn().mockResolvedValue({ ...baseRes, settledStatus: 'consumed', releasedDeltaMicro: '0' }),
    } as unknown as CreditReservationService;
    return { ctrl: new OrgCreditReservationController(svc), svc };
  }

  const orgReq = (id: string, scopeMode: 'single_org' | 'org_subtree' = 'single_org') =>
    ({ apiKey: { id: 'k1', scope: 'org', scopeMode }, orgId: id }) as unknown as RequestWithApiAuth;
  const adminReq = { apiKey: { id: 'ak', scope: 'admin' } } as unknown as RequestWithApiAuth;

  it('rejects cross-org single_org key on all endpoints', async () => {
    const { ctrl } = setup();
    const other = orgReq('org-other');
    expect(() => ctrl.release('org-1', { reservationId: 'r1' }, other)).toThrow(ForbiddenException);
    expect(() => ctrl.consume('org-1', { reservationId: 'r1', actualCreditsMicro: '1' }, other)).toThrow(ForbiddenException);
    expect(() => ctrl.extend('org-1', { reservationId: 'r1', ttlMs: 1000 }, other)).toThrow(ForbiddenException);
    await expect(ctrl.reserve('org-1', { amountCreditsMicro: '10' }, other)).rejects.toThrow(ForbiddenException);
    await expect(ctrl.lease('org-1', { amountCreditsMicro: '10' }, other)).rejects.toThrow(ForbiddenException);
    await expect(ctrl.renewLease('org-1', 'l1', { spentCreditsMicro: '5' }, other)).rejects.toThrow(ForbiddenException);
  });

  it('allows matching org key (case-insensitive), org_subtree key, and admin key', async () => {
    const { ctrl, svc } = setup();
    const match = orgReq('org-1');
    const sub = orgReq('org-parent', 'org_subtree');

    expect((await ctrl.reserve('ORG-1', { amountCreditsMicro: '10', idempotencyKey: 'k' }, match)).reservationId).toBe('res-1');
    expect(await ctrl.release('org-1', { reservationId: 'r1' }, sub)).toEqual({ released: true });
    expect(await ctrl.consume('org-1', { reservationId: 'r1', actualCreditsMicro: '5' }, adminReq)).toEqual({ consumed: true });
    expect(await ctrl.extend('org-1', { reservationId: 'r1', ttlMs: 5000 }, match)).toEqual({ extended: true, expiresAt: now });

    const lease = await ctrl.lease('org-1', { amountCreditsMicro: '50', ttlMs: 30_000 }, match);
    expect(lease.expiresAt).toBe(now.toISOString());

    (svc.acquireLease as jest.Mock).mockResolvedValueOnce({ ...baseRes, expiresAt: null });
    expect((await ctrl.lease('org-1', { amountCreditsMicro: '50' }, adminReq)).expiresAt).toBeNull();

    const renewed = await ctrl.renewLease('org-1', 'l1', { spentCreditsMicro: '10', nextAmountCreditsMicro: '50', ttlMs: 30_000 }, match);
    expect(renewed.expiresAt).toBe(now.toISOString());
    expect(renewed.settledStatus).toBe('consumed');

    (svc.renewLease as jest.Mock).mockResolvedValueOnce({ ...baseRes, expiresAt: null, settledStatus: 'released', releasedDeltaMicro: '5' });
    expect((await ctrl.renewLease('org-1', 'l1', { spentCreditsMicro: '0' }, adminReq)).expiresAt).toBeNull();
  });
});
