import {
  ChargeCadenceENUM,
  ChargeKindENUM,
  CreditBillingPeriodENUM,
  DiscountScopeTypeENUM,
  DiscountTypeENUM,
  MeterAggregationENUM,
  PricingModelENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import { DiscountRatingService } from '../../discounts/services/discount-rating.service.js';
import type { DiscountsService } from '../../discounts/services/discounts.service.js';
import type { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import type { MetersService } from '../../meters/services/meters.service.js';
import type { OrgFeeSchedulesService } from '../../meters/services/org-fee-schedules.service.js';
import type { OrganizationsService } from '../../organizations/services/organizations.service.js';
import type { PlansService } from '../../plans/services/plans.service.js';
import { ConfigDraftSimulatorService } from './config-draft-simulator.service.js';

const DRAFT_ID = '01900000-0000-7000-8000-000000001001';
const ORG_ID = '01900000-0000-7000-8000-000000001002';

describe('ConfigDraftSimulatorService', () => {
  const meters = {
    listMeters: jest.fn(),
    resolveActiveRateCard: jest.fn(),
  };
  const plans = {
    getPlanById: jest.fn(),
    getPlanBySlug: jest.fn(),
  };
  const creditPricing = {
    currentOrNull: jest.fn(),
  };
  const discounts = {
    getActiveDiscountsForBillingOrg: jest.fn(),
    resolveCandidateInputToRule: jest.fn(),
  };
  const orgs = {
    get: jest.fn(),
  };
  const feeSchedules = {
    listForOrg: jest.fn(),
  };

  let simulator: ConfigDraftSimulatorService;

  beforeEach(() => {
    jest.clearAllMocks();
    meters.listMeters.mockResolvedValue([]);
    meters.resolveActiveRateCard.mockResolvedValue(null);
    creditPricing.currentOrNull.mockResolvedValue(1_000_000n); // $0.01/credit
    discounts.getActiveDiscountsForBillingOrg.mockResolvedValue([]);
    orgs.get.mockResolvedValue({ id: ORG_ID, currency: 'USD' });
    feeSchedules.listForOrg.mockResolvedValue([]);

    simulator = new ConfigDraftSimulatorService(
      meters as unknown as MetersService,
      plans as unknown as PlansService,
      creditPricing as unknown as CreditPricingService,
      new DiscountRatingService(),
      discounts as unknown as DiscountsService,
      orgs as unknown as OrganizationsService,
      feeSchedules as unknown as OrgFeeSchedulesService,
    );
  });

  it('simulates recurring fees, one-time fees separately, AI credits, graduated tiers, discounts, and boundaries', async () => {
    discounts.resolveCandidateInputToRule.mockResolvedValue({
      id: 'candidate-0',
      code: 'SEATS20',
      name: '20% off seats',
      discountType: DiscountTypeENUM.PERCENTAGE,
      percentBps: 2000,
      amountCents: null,
      bonusQuantityMicro: null,
      overrideUnitPriceMicroCents: null,
      currency: 'USD',
      scopeType: DiscountScopeTypeENUM.METER,
      scopeTargets: { meterSlugs: ['seats'] },
      maxDiscountCentsPerPeriod: null,
      maxTotalDiscountCents: null,
      minSubtotalCents: null,
      stackingMode: 'STACKABLE',
      compoundMode: 'COMPOUND',
      applyOrder: 30,
      appliesToCustomRates: true,
      creditImpact: 'BILLING_ONLY',
      durationType: 'FOREVER',
      durationPeriods: null,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      effectiveTo: null,
      status: 'ACTIVE',
    });

    const result = await simulator.simulate(
      {
        id: DRAFT_ID,
        orgId: ORG_ID,
        payload: {
          meters: [
            {
              slug: 'seats',
              displayName: 'Active Seats',
              unit: 'seat',
              aggregation: MeterAggregationENUM.MAX,
              rateCard: {
                version: 'v1',
                pricingModel: PricingModelENUM.GRADUATED,
                includedQuantity: '5',
                tiers: [
                  { upToUnitsMicro: '10000000', unitPriceMicroCents: '1000000000' }, // $10/seat up to 10 billable
                  { upToUnitsMicro: null, unitPriceMicroCents: '500000000' }, // $5/seat thereafter
                ],
              },
            },
          ],
          plan: {
            slug: 'enterprise',
            name: 'Enterprise',
            creditPolicyDefaults: {
              billingPeriod: CreditBillingPeriodENUM.ANNUALLY,
              allotmentCredits: '12000', // 1000 credits/mo -> $10/mo at $0.01
            },
            feeDefaults: [
              {
                kind: ChargeKindENUM.BASE_FEE,
                cadence: ChargeCadenceENUM.MONTHLY,
                sku: 'platform-base',
                name: 'Platform Fee',
                amountCents: '10000', // $100/mo
              },
              {
                kind: ChargeKindENUM.FLAT_FEE,
                cadence: ChargeCadenceENUM.ONE_TIME,
                sku: 'onboarding',
                name: 'Onboarding Fee',
                amountCents: '250000', // $2500 one-time
              },
            ],
          },
          orgDeal: {
            orgId: ORG_ID,
            discounts: [
              {
                code: 'SEATS20',
                name: '20% off seats',
                discountType: DiscountTypeENUM.PERCENTAGE,
                percentBps: 2000,
                scopeType: DiscountScopeTypeENUM.METER,
                scopeTargets: { meterSlugs: ['seats'] },
              },
            ],
          },
          defaultSimulation: {
            meterQuantities: { seats: '15' }, // 5 free + 10 @ $10 = $100 gross -> -$20 = $80 net
            aiOverageCredits: '500', // $5/mo
          },
        },
      },
      {},
    );

    expect(result.totals.monthlyGrossCents).toBe('21500'); // $100 seats + $10 base credits + $5 overage + $100 platform
    expect(result.totals.monthlyDiscountCents).toBe('2000'); // -$20 seats discount
    expect(result.totals.monthlyNetCents).toBe('19500');
    expect(result.totals.quarterlyNetCents).toBe('58500');
    expect(result.totals.annualNetCents).toBe('234000');
    expect(result.totals.oneTimeNetCents).toBe('250000');
    expect(result.discountBreakdown).toHaveLength(1);
    expect(result.boundaryScenarios).toHaveLength(1);
    expect(result.boundaryScenarios[0]!.points.map((p) => p.label)).toEqual([
      'Zero',
      'Included limit',
      'Included + 1',
      'Tier 1 edge',
      'Tier 1 + 1',
    ]);
  });

  it('warns cleanly when org, plan, or meter rate card is missing and skips failing discount candidates', async () => {
    orgs.get.mockRejectedValue(new Error('not found'));
    plans.getPlanBySlug.mockRejectedValue(new Error('missing plan'));
    discounts.resolveCandidateInputToRule.mockRejectedValue(new Error('bad rule'));
    meters.listMeters.mockResolvedValue([
      {
        id: 'm-live',
        slug: 'api-calls',
        displayName: 'API Calls',
        unit: 'call',
        aggregation: MeterAggregationENUM.SUM,
        featureKey: null,
        isActive: true,
      },
    ]);
    meters.resolveActiveRateCard.mockResolvedValue({
      id: 'rc-live',
      orgId: null,
      pricingModel: PricingModelENUM.PER_UNIT,
      unitPriceMicroCents: 100_000n,
      packageSizeMicro: null,
      includedQuantityMicro: 0n,
      minimumChargeCents: null,
      maximumChargeCents: null,
      tiers: null,
    });
    feeSchedules.listForOrg.mockResolvedValue([
      {
        id: 'f-1',
        isActive: true,
        kind: ChargeKindENUM.BASE_FEE,
        cadence: ChargeCadenceENUM.QUARTERLY,
        sku: 'live-qtr',
        name: 'Quarterly Base',
        amountCents: 30000n,
        featureKey: null,
      },
    ]);

    const res = await simulator.simulate({
      id: DRAFT_ID,
      orgId: ORG_ID,
      payload: {
        meters: [
          {
            slug: 'unpriced',
            displayName: 'Unpriced',
            unit: 'unit',
            aggregation: MeterAggregationENUM.COUNT,
          },
        ],
        orgDeal: {
          orgId: ORG_ID,
          planSlug: 'ghost-plan',
          applyDefaults: false,
          discounts: [{ name: 'Bad' }],
        },
        defaultSimulation: {
          meterQuantities: { 'api-calls': '100', unpriced: '5' },
        },
      },
    });

    expect(res.warnings.length).toBeGreaterThanOrEqual(3);
    expect(res.lines.some((l) => l.sku === 'live-qtr' && l.source === 'LIVE')).toBe(true);
    expect(res.lines.some((l) => l.sku === 'meter:api-calls' && l.source === 'LIVE')).toBe(true);
  });

  it('applies BONUS_UNITS and FIXED_UNIT_PRICE pre-rating discounts accurately', async () => {
    discounts.resolveCandidateInputToRule
      .mockResolvedValueOnce({
        id: 'bonus-1',
        code: 'FREE10',
        name: '10 bonus seats',
        discountType: DiscountTypeENUM.BONUS_UNITS,
        percentBps: null,
        amountCents: null,
        bonusQuantityMicro: 10_000_000n,
        overrideUnitPriceMicroCents: null,
        currency: 'USD',
        scopeType: DiscountScopeTypeENUM.METER,
        scopeTargets: { meterSlugs: ['seats'] },
        maxDiscountCentsPerPeriod: null,
        maxTotalDiscountCents: null,
        minSubtotalCents: null,
        stackingMode: 'STACKABLE',
        compoundMode: 'COMPOUND',
        applyOrder: 10,
        appliesToCustomRates: true,
        creditImpact: 'BILLING_ONLY',
        durationType: 'FOREVER',
        durationPeriods: null,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
        effectiveTo: null,
        status: 'ACTIVE',
      })
      .mockResolvedValueOnce({
        id: 'fix-1',
        code: 'FIX5',
        name: '$5/unit override',
        discountType: DiscountTypeENUM.FIXED_UNIT_PRICE,
        percentBps: null,
        amountCents: null,
        bonusQuantityMicro: null,
        overrideUnitPriceMicroCents: 500_000_000n, // $5
        currency: 'USD',
        scopeType: DiscountScopeTypeENUM.METER,
        scopeTargets: { meterSlugs: ['storage'] },
        maxDiscountCentsPerPeriod: null,
        maxTotalDiscountCents: null,
        minSubtotalCents: null,
        stackingMode: 'STACKABLE',
        compoundMode: 'COMPOUND',
        applyOrder: 20,
        appliesToCustomRates: true,
        creditImpact: 'BILLING_ONLY',
        durationType: 'FOREVER',
        durationPeriods: null,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
        effectiveTo: null,
        status: 'ACTIVE',
      });

    const res = await simulator.simulate({
      id: DRAFT_ID,
      orgId: null,
      payload: {
        meters: [
          {
            slug: 'seats',
            displayName: 'Seats',
            unit: 'seat',
            aggregation: MeterAggregationENUM.MAX,
            rateCard: {
              version: 'v1',
              pricingModel: PricingModelENUM.PER_UNIT,
              unitPriceMicroCents: '1000000000', // $10
            },
          },
          {
            slug: 'storage',
            displayName: 'Storage',
            unit: 'gb',
            aggregation: MeterAggregationENUM.MAX,
            rateCard: {
              version: 'v1',
              pricingModel: PricingModelENUM.PER_UNIT,
              unitPriceMicroCents: '1000000000', // $10
            },
          },
        ],
        orgDeal: {
          discounts: [{ name: 'bonus' }, { name: 'fix' }],
        },
        defaultSimulation: {
          meterQuantities: { seats: '15', storage: '10' },
        },
      },
    });

    // seats: 15 @ $10 = $150 gross, 10 bonus -> 5 @ $10 = $50 net (-$100)
    // storage: 10 @ $10 = $100 gross, override $5 -> $50 net (-$50)
    expect(res.totals.monthlyGrossCents).toBe('25000');
    expect(res.totals.monthlyDiscountCents).toBe('15000');
    expect(res.totals.monthlyNetCents).toBe('10000');
  });
});
