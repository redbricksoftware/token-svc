import { CanActivate } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { CreditReservationController } from './credit-reservation.controller.js';
import { CreditReservationService, type CreditReserveResult } from '../services/credit-reservation.service.js';

const noopGuard: CanActivate = { canActivate: () => true };
const ORG = '11111111-1111-1111-1111-111111111111';

describe('CreditReservationController', () => {
  let controller: CreditReservationController;
  let reserve: jest.Mock;
  let release: jest.Mock;
  let consume: jest.Mock;

  beforeEach(async () => {
    reserve = jest.fn();
    release = jest.fn();
    consume = jest.fn();
    const m: TestingModule = await Test.createTestingModule({
      controllers: [CreditReservationController],
      providers: [{ provide: CreditReservationService, useValue: { reserve, release, consume } }],
    })
      .overrideGuard(AdminApiKeyGuard)
      .useValue(noopGuard)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue(noopGuard)
      .compile();
    controller = m.get(CreditReservationController);
  });

  const granted: CreditReserveResult = {
    configured: true,
    canProceed: true,
    reservationId: 'res-1',
    blockedBy: null,
    boundWindow: null,
    billingMode: BillingModeENUM.PREPAID,
    allotmentCredits: 100n,
    grantedCredits: 100n,
    spentCredits: 0n,
    heldCredits: 40n,
    remainingCredits: 60n,
    overageCapCredits: null,
    effectiveLimitCredits: 100n,
  };

  it('threads orgId + amountCreditsMicro + idempotencyKey into reserve() and serialises bigints to strings', async () => {
    reserve.mockResolvedValue(granted);
    const result = await controller.reserve(ORG, { amountCreditsMicro: '40000000', idempotencyKey: 'run-x' });
    expect(reserve).toHaveBeenCalledWith(ORG, '40000000', expect.any(Date), 'run-x');
    expect(result).toEqual({
      configured: true,
      canProceed: true,
      reservationId: 'res-1',
      blockedBy: null,
      // FLUX-UX-1 C1: on the wire for every reserve response, null unless a
      // velocity/period cap actually bound the refusal.
      boundWindow: null,
      billingMode: BillingModeENUM.PREPAID,
      allotmentCredits: '100',
      grantedCredits: '100',
      spentCredits: '0',
      heldCredits: '40',
      remainingCredits: '60',
      overageCapCredits: null,
      effectiveLimitCredits: '100',
    });
  });

  it('passes through an in-band refusal (canProceed:false, 200) with blockedBy widened to the wire enum', async () => {
    reserve.mockResolvedValue({ ...granted, canProceed: false, reservationId: null, blockedBy: 'CREDITS', heldCredits: 100n, remainingCredits: 0n });
    const result = await controller.reserve(ORG, { amountCreditsMicro: '20000000' });
    expect(reserve).toHaveBeenCalledWith(ORG, '20000000', expect.any(Date), undefined);
    expect(result.canProceed).toBe(false);
    expect(result.reservationId).toBeNull();
    expect(result.blockedBy).toBe('CREDITS');
  });

  it('threads reservationId into release()', async () => {
    release.mockResolvedValue({ released: true, status: 'released' });
    const result = await controller.release(ORG, { reservationId: 'res-1' });
    expect(release).toHaveBeenCalledWith(ORG, 'res-1');
    expect(result).toEqual({ released: true, status: 'released' });
  });

  it('threads reservationId into consume()', async () => {
    consume.mockResolvedValue({ consumed: true, status: 'consumed' });
    const result = await controller.consume(ORG, { reservationId: 'res-1' });
    expect(consume).toHaveBeenCalledWith(ORG, 'res-1');
    expect(result).toEqual({ consumed: true, status: 'consumed' });
  });
});
