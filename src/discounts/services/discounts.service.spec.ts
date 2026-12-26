import { describe, expect, it, jest } from '@jest/globals';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  DiscountDurationTypeENUM,
  DiscountScopeTypeENUM,
  DiscountTypeENUM,
  OrgDiscountStatusENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import type { Repository } from 'typeorm';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { FeatureDefinition } from '../../plans/entities/feature-definition.entity.js';
import type { DiscountTemplate } from '../entities/discount-template.entity.js';
import type { OrgDiscountApplication } from '../entities/org-discount-application.entity.js';
import type { OrgDiscount } from '../entities/org-discount.entity.js';
import { DiscountsService } from './discounts.service.js';

function makeMocks() {
  const templatesRepo = {
    find: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    findOneBy: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    create: jest.fn((x: Record<string, unknown>) => ({ ...x })),
    save: jest.fn(async (x: Record<string, unknown>) => ({ id: 'tpl-1', createdAt: new Date(), updatedAt: new Date(), ...x })),
    delete: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  };
  const orgDiscountsRepo = {
    find: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    findOneBy: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    count: jest.fn<(...args: unknown[]) => Promise<number>>().mockResolvedValue(0),
    create: jest.fn((x: Record<string, unknown>) => ({ ...x })),
    save: jest.fn(async (x: Record<string, unknown>) => ({ id: 'od-1', createdAt: new Date(), updatedAt: new Date(), ...x })),
    update: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  };
  const appsRepo = {
    find: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    createQueryBuilder: jest.fn(),
  };
  const orgRepo = {
    findOneBy: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({ id: 'org-1', name: 'Acme' }),
  };
  const featuresRepo = {
    find: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue([{ key: 'doc_ai' }]),
  };
  const svc = new DiscountsService(
    templatesRepo as unknown as Repository<DiscountTemplate>,
    orgDiscountsRepo as unknown as Repository<OrgDiscount>,
    appsRepo as unknown as Repository<OrgDiscountApplication>,
    orgRepo as unknown as Repository<Organization>,
    featuresRepo as unknown as Repository<FeatureDefinition>,
  );
  return { svc, templatesRepo, orgDiscountsRepo, appsRepo, orgRepo, featuresRepo };
}

describe('DiscountsService', () => {
  it('creates, updates, and prevents deleting referenced templates', async () => {
    const { svc, templatesRepo, orgDiscountsRepo } = makeMocks();
    templatesRepo.findOneBy.mockResolvedValueOnce(null);

    const created = await svc.createTemplate({
      code: 'PARTNER_20',
      name: 'Partner 20%',
      discountType: DiscountTypeENUM.PERCENTAGE,
      percentBps: 2000,
      scopeType: DiscountScopeTypeENUM.FEATURE_TAG,
      scopeTargets: { featureKeys: ['doc_ai'] },
    });
    expect(created.code).toBe('PARTNER_20');

    templatesRepo.findOneBy.mockResolvedValueOnce(created);
    await expect(svc.createTemplate({
      code: 'PARTNER_20',
      name: 'Dup',
      discountType: DiscountTypeENUM.PERCENTAGE,
      percentBps: 2000,
      scopeType: DiscountScopeTypeENUM.ALL_CHARGES,
    })).rejects.toBeInstanceOf(ConflictException);

    templatesRepo.findOneBy.mockResolvedValueOnce(created);
    orgDiscountsRepo.count.mockResolvedValueOnce(1);
    await expect(svc.deleteTemplate('tpl-1')).rejects.toBeInstanceOf(ConflictException);

    templatesRepo.findOneBy.mockResolvedValueOnce(created);
    orgDiscountsRepo.count.mockResolvedValueOnce(0);
    await svc.deleteTemplate('tpl-1');
    expect(templatesRepo.delete).toHaveBeenCalledWith({ id: 'tpl-1' });
  });

  it('validates discount values and unknown featureKeys', async () => {
    const { svc, templatesRepo, featuresRepo } = makeMocks();
    templatesRepo.findOneBy.mockResolvedValue(null);

    await expect(svc.createTemplate({
      code: 'BAD_PCT',
      name: 'Bad',
      discountType: DiscountTypeENUM.PERCENTAGE,
      percentBps: 0,
      scopeType: DiscountScopeTypeENUM.ALL_CHARGES,
    })).rejects.toBeInstanceOf(BadRequestException);

    await expect(svc.createTemplate({
      code: 'BAD_FIXED',
      name: 'Bad',
      discountType: DiscountTypeENUM.FIXED_AMOUNT,
      amountCents: '0',
      scopeType: DiscountScopeTypeENUM.ALL_CHARGES,
    })).rejects.toBeInstanceOf(BadRequestException);

    await expect(svc.createTemplate({
      code: 'BAD_BONUS_SCOPE',
      name: 'Bad',
      discountType: DiscountTypeENUM.BONUS_UNITS,
      bonusQuantityMicro: '100',
      scopeType: DiscountScopeTypeENUM.ALL_FEES,
    })).rejects.toBeInstanceOf(BadRequestException);

    await expect(svc.createTemplate({
      code: 'BAD_FIXED_PERIOD',
      name: 'Bad',
      discountType: DiscountTypeENUM.PERCENTAGE,
      percentBps: 1000,
      scopeType: DiscountScopeTypeENUM.ALL_CHARGES,
      durationType: DiscountDurationTypeENUM.FIXED_PERIODS,
      durationPeriods: null,
    })).rejects.toBeInstanceOf(BadRequestException);

    featuresRepo.find.mockResolvedValueOnce([]);
    await expect(svc.createTemplate({
      code: 'BAD_FEAT',
      name: 'Bad',
      discountType: DiscountTypeENUM.PERCENTAGE,
      percentBps: 1000,
      scopeType: DiscountScopeTypeENUM.FEATURE_TAG,
      scopeTargets: { featureKeys: ['missing_feat'] },
    })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('snapshots templates on org assign, enforces plan eligibility, pauses, revokes, and expires on plan change', async () => {
    const { svc, templatesRepo, orgDiscountsRepo, orgRepo } = makeMocks();
    const tpl = {
      id: 'tpl-1',
      code: 'PRO_20',
      name: 'Pro 20%',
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
      stackingMode: 'STACKABLE',
      compoundMode: 'COMPOUND',
      applyOrder: 50,
      appliesToCustomRates: false,
      creditImpact: 'BILLING_ONLY',
      durationType: 'FOREVER',
      durationPeriods: null,
      eligiblePlanSlugs: ['pro'],
      isActive: true,
    };

    templatesRepo.findOneBy.mockResolvedValueOnce(tpl);
    await expect(svc.assignOrgDiscount('org-1', { templateCode: 'PRO_20' }, { planSlug: 'starter' }))
      .rejects.toBeInstanceOf(BadRequestException);

    templatesRepo.findOneBy.mockResolvedValueOnce(tpl);
    const assigned = await svc.assignOrgDiscount('org-1', { templateCode: 'PRO_20' }, { planSlug: 'pro' });
    expect(assigned.name).toBe('Pro 20%');
    expect(assigned.templateId).toBe('tpl-1');

    orgDiscountsRepo.findOneBy.mockResolvedValueOnce(assigned);
    const paused = await svc.updateOrgDiscount('org-1', 'od-1', { status: OrgDiscountStatusENUM.PAUSED });
    expect(paused.status).toBe(OrgDiscountStatusENUM.PAUSED);

    orgDiscountsRepo.findOneBy.mockResolvedValueOnce(paused);
    const revoked = await svc.revokeOrgDiscount('org-1', 'od-1', { reason: 'Deal cancelled' });
    expect(revoked.status).toBe(OrgDiscountStatusENUM.REVOKED);
    expect(revoked.revokedReason).toBe('Deal cancelled');

    orgDiscountsRepo.findOneBy.mockResolvedValueOnce(revoked);
    await expect(svc.updateOrgDiscount('org-1', 'od-1', { status: OrgDiscountStatusENUM.ACTIVE }))
      .rejects.toBeInstanceOf(BadRequestException);

    const endAt = new Date('2026-12-31T00:00:00Z');
    await svc.expirePlanLinkedDiscounts('org-1', endAt);
    expect(orgDiscountsRepo.update).toHaveBeenCalledWith(
      { orgId: 'org-1', status: OrgDiscountStatusENUM.ACTIVE, keepOnPlanChange: false },
      { status: OrgDiscountStatusENUM.EXPIRED, effectiveTo: endAt },
    );

    orgRepo.findOneBy.mockResolvedValueOnce(null);
    await expect(svc.listOrgDiscounts('missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('records immutable ledger rows idempotently and aggregates lifetime applied cents', async () => {
    const { svc, appsRepo } = makeMocks();
    const execute = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const qb = {
      insert: jest.fn().mockReturnThis(),
      into: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      orIgnore: jest.fn().mockReturnThis(),
      execute,
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn<() => Promise<unknown>>().mockResolvedValue([{ id: 'od-1', total: '2500' }]),
    };
    appsRepo.createQueryBuilder.mockReturnValue(qb);

    const map = await svc.getLifetimeAppliedByDiscountId('org-1');
    expect(map.get('od-1')).toBe(2500n);

    await svc.recordApplications(
      'org-1',
      {
        orgId: 'org-1',
        orgName: 'Acme',
        currency: 'USD',
        from: '2026-12-01T00:00:00Z',
        to: '2027-01-01T00:00:00Z',
        subtotalGrossCents: '10000',
        totalDiscountCents: '3000',
        totalCents: '7000',
        totalUsd: '70.00',
        totalCreditsMicro: '0',
        discountBreakdown: [
          {
            orgDiscountId: 'od-inv',
            code: 'INV',
            name: 'Invoice 10%',
            discountType: DiscountTypeENUM.PERCENTAGE,
            scopeType: DiscountScopeTypeENUM.ALL_CHARGES,
            totalDiscountCents: '1000',
            totalDiscountUsd: '10.00',
          },
        ],
        lines: [
          {
            kind: 'METER',
            sku: 'meter:api-calls',
            name: 'API Calls',
            unit: 'call',
            quantityMicro: '1000000',
            quantityDecimal: '1',
            unitPriceMicroCents: '0',
            grossCents: '10000',
            discountCents: '2000',
            totalCents: '8000',
            totalUsd: '80.00',
            creditsMicro: '0',
            appliedDiscounts: [
              {
                orgDiscountId: 'od-1',
                code: 'MTR',
                name: 'API 20%',
                discountType: DiscountTypeENUM.PERCENTAGE,
                scopeType: DiscountScopeTypeENUM.METER,
                amountCents: '2000',
                amountUsd: '20.00',
              },
            ],
          },
        ],
      },
      new Date('2026-12-01T00:00:00Z'),
      new Date('2027-01-01T00:00:00Z'),
      'sub-1',
    );
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
