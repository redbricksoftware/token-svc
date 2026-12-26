import { describe, expect, it, jest } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { DiscountScopeTypeENUM, DiscountTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { AdminDiscountsPreviewController } from './admin-discounts-preview.controller.js';
import type { DiscountsService } from '../../discounts/services/discounts.service.js';
import type { MeterAggregationService } from '../services/meter-aggregation.service.js';

describe('AdminDiscountsPreviewController', () => {
  it('validates date range and delegates candidate override preview to MeterAggregationService', async () => {
    const discounts = {
      resolveCandidateInputToRule: jest.fn<() => Promise<unknown>>().mockResolvedValue({ id: 'candidate-0' }),
    };
    const agg = {
      buildOrgPeriodSummary: jest.fn<() => Promise<unknown>>().mockResolvedValue({ totalCents: '8000' }),
    };
    const ctrl = new AdminDiscountsPreviewController(
      discounts as unknown as DiscountsService,
      agg as unknown as MeterAggregationService,
    );

    await expect(
      ctrl.previewOrgDiscounts('org-1', { from: 'bad', to: '2026-12-31T00:00:00Z' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const res = await ctrl.previewOrgDiscounts('org-1', {
      from: '2026-12-01T00:00:00Z',
      to: '2027-01-01T00:00:00Z',
      candidateDiscounts: [
        {
          name: 'Test 20%',
          discountType: DiscountTypeENUM.PERCENTAGE,
          percentBps: 2000,
          scopeType: DiscountScopeTypeENUM.ALL_CHARGES,
        },
      ],
    });
    expect(res.totalCents).toBe('8000');
    expect(discounts.resolveCandidateInputToRule).toHaveBeenCalledTimes(1);
    expect(agg.buildOrgPeriodSummary).toHaveBeenCalled();
  });
});
