import { jest } from '@jest/globals';
import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  BillingModeENUM,
  ChargeCadenceENUM,
  ChargeKindENUM,
  CreditBillingPeriodENUM,
  MeterCapWindowENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import { FeatureValueTypeENUM } from '../entities/feature-definition.entity.js';
import { PlansService } from './plans.service.js';

describe('PlansService', () => {
  const plansRepo = {
    find: jest.fn<() => Promise<unknown[]>>(),
    findOneBy: jest.fn<() => Promise<unknown>>(),
    create: jest.fn((v: unknown) => v),
    save: jest.fn(async (v: unknown) => v),
    delete: jest.fn<() => Promise<unknown>>(),
  };
  const assignmentsRepo = {
    count: jest.fn<() => Promise<number>>(),
    findOne: jest.fn<() => Promise<unknown>>(),
    update: jest.fn<() => Promise<unknown>>(),
    create: jest.fn((v: unknown) => v),
    save: jest.fn(async (v: unknown) => v),
  };
  const orgRepo = {
    findOneBy: jest.fn<() => Promise<unknown>>(),
  };
  const feesRepo = {
    findOneBy: jest.fn<() => Promise<unknown>>(),
    create: jest.fn((v: unknown) => v),
    save: jest.fn(async (v: unknown) => v),
  };
  const capsRepo = {
    find: jest.fn<() => Promise<unknown[]>>(),
    findOne: jest.fn<() => Promise<unknown>>(),
    create: jest.fn((v: unknown) => v),
    save: jest.fn(async (v: unknown) => v),
  };
  const meters = {
    getMeterBySlug: jest.fn<() => Promise<unknown>>(),
    listMeters: jest.fn<() => Promise<unknown[]>>(),
  };
  const capService = {
    evaluateCapsForEvent: jest.fn<() => Promise<unknown[]>>(),
  };
  const creditPolicy = {
    upsert: jest.fn<() => Promise<unknown>>(),
    setMetering: jest.fn<() => Promise<unknown>>(),
  };
  const creditGate = {
    creditVerdict: jest.fn<() => Promise<unknown>>(),
  };
  const periodClose = {
    changeTerms: jest.fn<() => Promise<unknown>>(),
  };
  const ds = {
    transaction: jest.fn(async (fn: (em: { getRepository: () => typeof assignmentsRepo }) => Promise<unknown>) =>
      fn({ getRepository: () => assignmentsRepo }),
    ),
  };

  let svc: PlansService;

  beforeEach(() => {
    jest.clearAllMocks();
    svc = new PlansService(
      plansRepo as never,
      assignmentsRepo as never,
      orgRepo as never,
      feesRepo as never,
      capsRepo as never,
      meters as never,
      capService as never,
      creditPolicy as never,
      creditGate as never,
      periodClose as never,
      ds as never,
    );
  });

  it('rejects deleting a plan that has active org assignments', async () => {
    plansRepo.findOneBy.mockResolvedValue({ id: 'p1', slug: 'pro' });
    assignmentsRepo.count.mockResolvedValue(2);

    await expect(svc.deletePlan('p1')).rejects.toThrow(ConflictException);
    expect(plansRepo.delete).not.toHaveBeenCalled();
  });

  it('assigns a plan and materializes credit policy, fee schedules, and meter caps', async () => {
    const plan = {
      id: 'p1',
      slug: 'pro',
      name: 'Pro',
      isActive: true,
      creditPolicyDefaults: {
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.MONTHLY,
        allotmentCredits: '5000',
        rolloverPercent: 10,
      },
      feeDefaults: [
        {
          kind: ChargeKindENUM.BASE_FEE,
          cadence: ChargeCadenceENUM.MONTHLY,
          sku: 'platform:pro',
          name: 'Pro Base Fee',
          amountCents: '9900',
        },
      ],
      meterCapDefaults: [
        {
          meterSlug: 'seats',
          window: MeterCapWindowENUM.MONTH,
          softCap: '20',
          hardCap: '25',
          thresholdPercents: [80],
          enforceHardCap: true,
        },
      ],
      entitlements: { sso: true, maxSeats: 25 },
    };

    orgRepo.findOneBy.mockResolvedValue({ id: 'o1', name: 'Acme' });
    plansRepo.findOneBy.mockResolvedValue(plan);
    meters.getMeterBySlug.mockResolvedValue({ id: 'm1', slug: 'seats' });
    feesRepo.findOneBy.mockResolvedValue(null);
    capsRepo.findOne.mockResolvedValue(null);

    const assigned = await svc.assignPlanToOrg('o1', {
      planSlug: 'pro',
      applyDefaults: true,
      entitlementOverrides: { maxSeats: 50 },
    });

    expect(assigned.plan).toBe(plan);
    expect(periodClose.changeTerms).toHaveBeenCalledWith(
      'o1',
      expect.objectContaining({
        billingMode: BillingModeENUM.PREPAID,
        allotmentCredits: 5000n,
        rolloverPercent: 10,
      }),
    );
    expect(feesRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'o1', sku: 'platform:pro', amountCents: 9900n }),
    );
    expect(capsRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'o1',
        meterSlug: 'seats',
        softCapMicro: 20_000_000n,
        hardCapMicro: 25_000_000n,
        enforceHardCap: true,
      }),
    );
  });

  it('merges plan entitlements with overrides and computes cap utilizationPercent', async () => {
    orgRepo.findOneBy.mockResolvedValue({ id: 'o1', name: 'Acme' });
    assignmentsRepo.findOne.mockResolvedValue({
      id: 'a1',
      orgId: 'o1',
      planId: 'p1',
      effectiveFrom: new Date('2026-12-01T00:00:00.000Z'),
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
      entitlementOverrides: { maxSeats: 50 },
      plan: { id: 'p1', slug: 'pro', name: 'Pro', entitlements: { sso: true, maxSeats: 25 } },
    });
    capsRepo.find.mockResolvedValue([
      {
        id: 'c1',
        orgId: 'o1',
        meterSlug: 'seats',
        window: MeterCapWindowENUM.MONTH,
        dimensionKey: null,
        dimensionValue: null,
        softCapMicro: 40_000_000n,
        hardCapMicro: 50_000_000n,
        thresholdPercents: [80],
        enforceHardCap: true,
      },
    ]);
    meters.listMeters.mockResolvedValue([{ slug: 'seats', displayName: 'Seats', unit: 'seat' }]);
    capService.evaluateCapsForEvent.mockResolvedValue([
      {
        cap: { id: 'c1' },
        currentUsed: 25_000_000n,
        softCapExceeded: false,
        hardCapExceeded: false,
      },
    ]);
    creditGate.creditVerdict.mockResolvedValue({
      configured: true,
      canProceed: true,
      blockedBy: null,
      billingMode: BillingModeENUM.PREPAID,
      allotmentCredits: 5000n,
      grantedCredits: 5000n,
      spentCredits: 1000n,
      remainingCredits: 4000n,
      overageCapCredits: null,
      effectiveLimitCredits: 5000n,
    });

    const snap = await svc.resolveOrgEntitlements('o1');
    expect(snap.plan).toEqual({ id: 'p1', slug: 'pro', name: 'Pro' });
    expect(snap.entitlements).toEqual({ sso: true, maxSeats: 50 });
    expect(snap.meterCaps[0]).toMatchObject({
      meterSlug: 'seats',
      usedDecimal: '25',
      hardCapDecimal: '50',
      utilizationPercent: 50,
    });
    expect(snap.credits.remainingCredits).toBe('4000');
  });

  it('validates plan entitlements against configured feature definitions including multi_select string[]', async () => {
    const featuresRepo = {
      find: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([
        { key: 'supportTier', valueType: FeatureValueTypeENUM.SINGLE_SELECT, options: ['email', 'priority'] },
        { key: 'regions', valueType: FeatureValueTypeENUM.MULTI_SELECT, options: ['us-east', 'eu-west'] },
      ]),
    };
    const svcWithFeatures = new PlansService(
      plansRepo as never,
      assignmentsRepo as never,
      orgRepo as never,
      feesRepo as never,
      capsRepo as never,
      meters as never,
      capService as never,
      creditPolicy as never,
      creditGate as never,
      periodClose as never,
      ds as never,
      featuresRepo as never,
    );

    plansRepo.findOneBy.mockResolvedValue(null);

    await expect(
      svcWithFeatures.createPlan({
        slug: 'bad-enum',
        name: 'Bad Enum',
        entitlements: { supportTier: 'telepathy' },
      }),
    ).rejects.toThrow(BadRequestException);

    const created = await svcWithFeatures.createPlan({
      slug: 'good-enum',
      name: 'Good Enum',
      entitlements: { supportTier: 'priority', regions: ['us-east', 'eu-west'] } as never,
    });
    expect(created.entitlements).toEqual({
      supportTier: 'priority',
      regions: ['us-east', 'eu-west'],
    });
  });

  it('rejects prototype-polluting entitlement keys (__proto__, constructor, prototype)', async () => {
    plansRepo.findOneBy.mockResolvedValue(null);
    for (const badKey of ['__proto__', 'constructor', 'prototype']) {
      const entitlements = JSON.parse(`{"${badKey}": true}`) as Record<string, boolean>;
      await expect(
        svc.createPlan({
          slug: `bad-${badKey}`,
          name: 'Bad Key',
          entitlements,
        }),
      ).rejects.toThrow(BadRequestException);
    }
  });
});
