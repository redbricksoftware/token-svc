import { describe, expect, it, jest } from '@jest/globals';
import { OrgDiscountStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import { OrgDiscountsController } from './org-discounts.controller.js';
import type { DiscountsService } from '../services/discounts.service.js';

describe('OrgDiscountsController', () => {
  it('returns active discounts for the authenticated org with lifetime applied totals', async () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const svc = {
      listOrgDiscounts: jest.fn<() => Promise<unknown>>().mockResolvedValue([
        {
          id: 'od-1',
          orgId: 'org-1',
          templateId: null,
          planAssignmentId: null,
          keepOnPlanChange: true,
          code: 'VIP',
          name: 'VIP 15%',
          description: null,
          discountType: 'PERCENTAGE',
          percentBps: 1500,
          amountCents: null,
          bonusQuantityMicro: null,
          overrideUnitPriceMicroCents: null,
          currency: 'USD',
          scopeType: 'ALL_CHARGES',
          scopeTargets: {},
          maxDiscountCentsPerPeriod: null,
          maxTotalDiscountCents: null,
          minSubtotalCents: null,
          stackingMode: 'STACKABLE',
          compoundMode: 'COMPOUND',
          applyOrder: 50,
          appliesToCustomRates: false,
          creditImpact: 'BILLING_ONLY',
          durationType: 'FOREVER',
          durationPeriods: null,
          effectiveFrom: now,
          effectiveTo: null,
          status: OrgDiscountStatusENUM.ACTIVE,
          reason: null,
          externalRef: null,
          createdBy: null,
          revokedAt: null,
          revokedBy: null,
          revokedReason: null,
          createdAt: now,
          updatedAt: now,
        },
      ]),
      getLifetimeAppliedByDiscountId: jest.fn<() => Promise<Map<string, bigint>>>().mockResolvedValue(new Map([['od-1', 1200n]])),
    };
    const ctrl = new OrgDiscountsController(svc as unknown as DiscountsService);
    const res = await ctrl.listOwn('org-1');
    expect(res.items).toHaveLength(1);
    expect(res.items[0]?.lifetimeAppliedCents).toBe('1200');
  });
});
