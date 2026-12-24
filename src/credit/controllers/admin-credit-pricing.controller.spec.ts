import { NotFoundException, CanActivate } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { AdminCreditPricingController } from './admin-credit-pricing.controller.js';
import { CreditPricingService } from '../services/credit-pricing.service.js';
import { CreditRateCardService } from '../services/credit-rate-card.service.js';
import { CreditReconService } from '../services/credit-recon.service.js';

const noopGuard: CanActivate = { canActivate: () => true };

describe('AdminCreditPricingController', () => {
  let controller: AdminCreditPricingController;
  let currentOrNull: jest.Mock;
  let setPeg: jest.Mock;

  beforeEach(async () => {
    currentOrNull = jest.fn();
    setPeg = jest.fn();
    const m: TestingModule = await Test.createTestingModule({
      controllers: [AdminCreditPricingController],
      providers: [
        { provide: CreditPricingService, useValue: { currentOrNull, setPeg } },
        { provide: CreditRateCardService, useValue: { list: jest.fn(), getById: jest.fn(), createDraft: jest.fn(), updateDraft: jest.fn(), deleteDraft: jest.fn(), publish: jest.fn(), retire: jest.fn(), marginReadout: jest.fn() } },
        { provide: CreditReconService, useValue: { reconcile: jest.fn() } },
      ],
    })
      .overrideGuard(AdminApiKeyGuard)
      .useValue(noopGuard)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue(noopGuard)
      .compile();
    controller = m.get(AdminCreditPricingController);
  });

  it('404s when no peg row exists yet', async () => {
    currentOrNull.mockResolvedValue(null);
    await expect(controller.getPeg()).rejects.toThrow(NotFoundException);
  });

  it('returns the peg as a wire string when one is effective', async () => {
    currentOrNull.mockResolvedValue(990_000n);
    await expect(controller.getPeg()).resolves.toEqual({ creditValueMicroCents: '990000' });
  });

  it('sets a new effective-dated peg and returns bigint serialized as string', async () => {
    setPeg.mockResolvedValue({ id: 'p1', creditValueMicroCents: 1_000_000n, effectiveFrom: new Date('2026-01-01T00:00:00.000Z'), createdBy: 'admin' });
    const out = await controller.setPeg({ creditValueMicroCents: '1000000', effectiveFrom: '2026-01-01T00:00:00.000Z' });
    expect(out.creditValueMicroCents).toBe('1000000');
  });
});
