import { describe, expect, it, jest } from '@jest/globals';
import {
  DiscountCompoundModeENUM,
  DiscountCreditImpactENUM,
  DiscountDurationTypeENUM,
  DiscountScopeTypeENUM,
  DiscountStackingModeENUM,
  DiscountTypeENUM,
  OrgDiscountStatusENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import { AdminDiscountsController } from './admin-discounts.controller.js';
import type { DiscountsService } from '../services/discounts.service.js';

const NOW = new Date('2026-12-01T00:00:00Z');

const SAMPLE_TPL = {
  id: 'tpl-1',
  code: 'PARTNER_20',
  name: 'Partner 20%',
  description: null,
  discountType: DiscountTypeENUM.PERCENTAGE,
  percentBps: 2000,
  amountCents: null,
  bonusQuantityMicro: null,
  overrideUnitPriceMicroCents: null,
  currency: 'USD',
  scopeType: DiscountScopeTypeENUM.ALL_CHARGES,
  scopeTargets: {},
  maxDiscountCentsPerPeriod: null,
  maxTotalDiscountCents: null,
  minSubtotalCents: null,
  stackingMode: DiscountStackingModeENUM.STACKABLE,
  compoundMode: DiscountCompoundModeENUM.COMPOUND,
  applyOrder: 50,
  appliesToCustomRates: false,
  creditImpact: DiscountCreditImpactENUM.BILLING_ONLY,
  durationType: DiscountDurationTypeENUM.FOREVER,
  durationPeriods: null,
  eligiblePlanSlugs: null,
  isActive: true,
  createdAt: NOW,
  updatedAt: NOW,
};

const SAMPLE_ORG_DISC = {
  ...SAMPLE_TPL,
  id: 'od-1',
  orgId: 'org-1',
  templateId: 'tpl-1',
  planAssignmentId: null,
  keepOnPlanChange: false,
  effectiveFrom: NOW,
  effectiveTo: null,
  status: OrgDiscountStatusENUM.ACTIVE,
  reason: null,
  externalRef: null,
  createdBy: null,
  revokedAt: null,
  revokedBy: null,
  revokedReason: null,
};

describe('AdminDiscountsController', () => {
  it('delegates CRUD, org discount management, and application listing to DiscountsService', async () => {
    const svc = {
      listTemplates: jest.fn<() => Promise<unknown>>().mockResolvedValue([SAMPLE_TPL]),
      getTemplateById: jest.fn<() => Promise<unknown>>().mockResolvedValue(SAMPLE_TPL),
      createTemplate: jest.fn<() => Promise<unknown>>().mockResolvedValue(SAMPLE_TPL),
      updateTemplate: jest.fn<() => Promise<unknown>>().mockResolvedValue(SAMPLE_TPL),
      deleteTemplate: jest.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined),
      listOrgDiscounts: jest.fn<() => Promise<unknown>>().mockResolvedValue([SAMPLE_ORG_DISC]),
      getLifetimeAppliedByDiscountId: jest.fn<() => Promise<Map<string, bigint>>>().mockResolvedValue(new Map([['od-1', 500n]])),
      assignOrgDiscount: jest.fn<() => Promise<unknown>>().mockResolvedValue(SAMPLE_ORG_DISC),
      updateOrgDiscount: jest.fn<() => Promise<unknown>>().mockResolvedValue(SAMPLE_ORG_DISC),
      revokeOrgDiscount: jest.fn<() => Promise<unknown>>().mockResolvedValue({ ...SAMPLE_ORG_DISC, status: OrgDiscountStatusENUM.REVOKED }),
      listApplications: jest.fn<() => Promise<unknown>>().mockResolvedValue([
        {
          id: 'app-1',
          orgId: 'org-1',
          orgDiscountId: 'od-1',
          periodStart: NOW,
          periodEnd: NOW,
          targetSku: 'meter:api',
          grossCents: '1000',
          discountCents: '200',
          netCents: '800',
          submissionId: 'sub-1',
          createdAt: NOW,
        },
      ]),
    };

    const ctrl = new AdminDiscountsController(svc as unknown as DiscountsService);

    expect((await ctrl.listTemplates('true')).items).toHaveLength(1);
    expect((await ctrl.getTemplate('tpl-1')).code).toBe('PARTNER_20');
    expect((await ctrl.createTemplate(SAMPLE_TPL as unknown as Parameters<typeof ctrl.createTemplate>[0])).id).toBe('tpl-1');
    expect((await ctrl.updateTemplate('tpl-1', { isActive: false })).id).toBe('tpl-1');
    await ctrl.deleteTemplate('tpl-1');
    expect(svc.deleteTemplate).toHaveBeenCalledWith('tpl-1');

    const orgList = await ctrl.listOrgDiscounts('org-1');
    expect(orgList.items[0]?.lifetimeAppliedCents).toBe('500');
    expect((await ctrl.assignOrgDiscount('org-1', { templateCode: 'PARTNER_20' })).id).toBe('od-1');
    expect((await ctrl.updateOrgDiscount('org-1', 'od-1', { status: OrgDiscountStatusENUM.PAUSED })).id).toBe('od-1');
    expect((await ctrl.revokeOrgDiscount('org-1', 'od-1', { reason: 'done' })).status).toBe(OrgDiscountStatusENUM.REVOKED);
    expect((await ctrl.listApplications('org-1')).items[0]?.discountCents).toBe('200');
  });
});
