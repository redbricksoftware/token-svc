import { describe, expect, it } from '@jest/globals';
import {
  ChargeKindENUM,
  DiscountCompoundModeENUM,
  DiscountCreditImpactENUM,
  DiscountDurationTypeENUM,
  DiscountScopeTypeENUM,
  DiscountStackingModeENUM,
  DiscountTypeENUM,
  OrgDiscountStatusENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import {
  DiscountRatingService,
  isDiscountActiveInPeriod,
  matchesLineScope,
  resolveBonusUnitsForMeter,
  resolveFixedUnitPriceOverride,
  type DiscountRule,
  type RateableLineMeta,
} from './discount-rating.service.js';

function makeRule(overrides: Partial<DiscountRule> = {}): DiscountRule {
  return {
    id: 'disc-1',
    code: 'TEST',
    name: 'Test Discount',
    discountType: DiscountTypeENUM.PERCENTAGE,
    percentBps: 2000,
    amountCents: null,
    bonusQuantityMicro: null,
    overrideUnitPriceMicroCents: null,
    currency: 'USD',
    scopeType: DiscountScopeTypeENUM.METER,
    scopeTargets: { meterSlugs: ['api-calls'] },
    maxDiscountCentsPerPeriod: null,
    maxTotalDiscountCents: null,
    minSubtotalCents: null,
    stackingMode: DiscountStackingModeENUM.STACKABLE,
    compoundMode: DiscountCompoundModeENUM.COMPOUND,
    applyOrder: 30,
    appliesToCustomRates: false,
    creditImpact: DiscountCreditImpactENUM.BILLING_ONLY,
    durationType: DiscountDurationTypeENUM.FOREVER,
    durationPeriods: null,
    effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    effectiveTo: null,
    status: OrgDiscountStatusENUM.ACTIVE,
    ...overrides,
  };
}

function makeMeterLine(cents: string, meterSlug = 'api-calls', featureKey: string | null = null, hasCustomRateCard = false): RateableLineMeta {
  return {
    line: {
      kind: 'METER',
      sku: `meter:${meterSlug}`,
      name: meterSlug,
      unit: 'call',
      quantityMicro: '1000000',
      quantityDecimal: '1',
      unitPriceMicroCents: '0',
      totalCents: cents,
      totalUsd: '0.00',
      creditsMicro: '0',
    },
    meterSlug,
    featureKey,
    hasCustomRateCard,
  };
}

describe('DiscountRatingService', () => {
  const svc = new DiscountRatingService();

  it('evaluates isDiscountActiveInPeriod across status, dates, ONE_TIME, and FIXED_PERIODS', () => {
    const janStart = new Date('2026-01-01T00:00:00Z');
    const febStart = new Date('2026-02-01T00:00:00Z');
    const marStart = new Date('2026-03-01T00:00:00Z');
    const aprStart = new Date('2026-04-01T00:00:00Z');

    expect(isDiscountActiveInPeriod(makeRule({ status: OrgDiscountStatusENUM.PAUSED }), janStart, febStart)).toBe(false);
    expect(isDiscountActiveInPeriod(makeRule({ effectiveFrom: marStart }), janStart, febStart)).toBe(false);
    expect(isDiscountActiveInPeriod(makeRule({ effectiveTo: janStart }), janStart, febStart)).toBe(false);

    const oneTime = makeRule({ durationType: DiscountDurationTypeENUM.ONE_TIME, effectiveFrom: new Date('2026-01-15T00:00:00Z') });
    expect(isDiscountActiveInPeriod(oneTime, janStart, febStart)).toBe(true);
    expect(isDiscountActiveInPeriod(oneTime, febStart, marStart)).toBe(false);

    const twoMonths = makeRule({ durationType: DiscountDurationTypeENUM.FIXED_PERIODS, durationPeriods: 2, effectiveFrom: janStart });
    expect(isDiscountActiveInPeriod(twoMonths, janStart, febStart)).toBe(true);
    expect(isDiscountActiveInPeriod(twoMonths, febStart, marStart)).toBe(true);
    expect(isDiscountActiveInPeriod(twoMonths, marStart, aprStart)).toBe(false);
  });

  it('matches every scope type including FEATURE_TAG and respects appliesToCustomRates', () => {
    const customLine = makeMeterLine('1000', 'api-calls', 'doc_ai', true);
    expect(matchesLineScope(makeRule({ appliesToCustomRates: false }), customLine)).toBe(false);
    expect(matchesLineScope(makeRule({ appliesToCustomRates: true }), customLine)).toBe(true);

    const featureLine = makeMeterLine('1000', 'pages', 'doc_ai');
    expect(matchesLineScope(makeRule({ scopeType: DiscountScopeTypeENUM.FEATURE_TAG, scopeTargets: { featureKeys: ['doc_ai'] } }), featureLine)).toBe(true);
    expect(matchesLineScope(makeRule({ scopeType: DiscountScopeTypeENUM.ALL_METERS }), featureLine)).toBe(true);
    expect(matchesLineScope(makeRule({ scopeType: DiscountScopeTypeENUM.ALL_CHARGES }), featureLine)).toBe(false);

    const feeLine: RateableLineMeta = {
      line: { kind: 'BASE_FEE', sku: 'fee:base', name: 'Base', unit: 'fee', quantityMicro: '1000000', quantityDecimal: '1', unitPriceMicroCents: '0', totalCents: '5000', totalUsd: '50.00', creditsMicro: '0' },
      feeKind: ChargeKindENUM.BASE_FEE,
      feeSku: 'fee:base',
      featureKey: 'doc_ai',
    };
    expect(matchesLineScope(makeRule({ scopeType: DiscountScopeTypeENUM.ALL_FEES }), feeLine)).toBe(true);
    expect(matchesLineScope(makeRule({ scopeType: DiscountScopeTypeENUM.FEE_SKU, scopeTargets: { feeSkus: ['fee:base'] } }), feeLine)).toBe(true);
    expect(matchesLineScope(makeRule({ scopeType: DiscountScopeTypeENUM.FEE_KIND, scopeTargets: { feeKind: ChargeKindENUM.BASE_FEE } }), feeLine)).toBe(true);
    expect(matchesLineScope(makeRule({ scopeType: DiscountScopeTypeENUM.FEATURE_TAG, scopeTargets: { featureKeys: ['doc_ai'] } }), feeLine)).toBe(true);

    const llmLine: RateableLineMeta = {
      line: { kind: 'LLM', sku: 'llm:anthropic/claude', name: 'Claude', unit: 'request', quantityMicro: '1000000', quantityDecimal: '1', unitPriceMicroCents: '0', totalCents: '2000', totalUsd: '20.00', creditsMicro: '0' },
      llmSlug: 'anthropic',
      modelSlug: 'claude',
    };
    expect(matchesLineScope(makeRule({ scopeType: DiscountScopeTypeENUM.ALL_LLM }), llmLine)).toBe(true);
    expect(matchesLineScope(makeRule({ scopeType: DiscountScopeTypeENUM.LLM_MODEL, scopeTargets: { llmSlug: 'anthropic', modelSlug: 'claude' } }), llmLine)).toBe(true);
    expect(matchesLineScope(makeRule({ scopeType: DiscountScopeTypeENUM.LLM_MODEL, scopeTargets: { llmSlug: 'openai' } }), llmLine)).toBe(false);
  });

  it('resolves BONUS_UNITS and FIXED_UNIT_PRICE overrides', () => {
    const bonus = makeRule({
      id: 'b1',
      discountType: DiscountTypeENUM.BONUS_UNITS,
      percentBps: null,
      bonusQuantityMicro: 5_000_000n,
      scopeType: DiscountScopeTypeENUM.FEATURE_TAG,
      scopeTargets: { featureKeys: ['doc_ai'] },
    });
    const fixed = makeRule({
      id: 'f1',
      discountType: DiscountTypeENUM.FIXED_UNIT_PRICE,
      percentBps: null,
      overrideUnitPriceMicroCents: 500_000n,
      applyOrder: 15,
    });
    expect(resolveBonusUnitsForMeter('pages', 'doc_ai', false, [bonus, fixed]).totalBonusMicro).toBe(5_000_000n);
    expect(resolveFixedUnitPriceOverride('api-calls', null, false, [bonus, fixed])?.unitPriceMicroCents).toBe(500_000n);
    expect(resolveFixedUnitPriceOverride('other', null, false, [bonus, fixed])).toBeNull();
  });

  it('applies compound vs additive stacking, exclusive vs best-only, caps, minSubtotal, and floors at 0', () => {
    const line = makeMeterLine('10000'); // $100.00

    // Compound: 20% then 10% -> $80 -> $72 ($28 off)
    const compound = svc.applyDiscountsToLines({
      lines: [line],
      activeRules: [
        makeRule({ id: 'a', percentBps: 2000, applyOrder: 10 }),
        makeRule({ id: 'b', percentBps: 1000, applyOrder: 20 }),
      ],
    });
    expect(compound.totalDiscountCents).toBe(2800n);
    expect(compound.totalCents).toBe(7200n);

    // Additive: 20% + 10% -> $30 off
    const additive = svc.applyDiscountsToLines({
      lines: [line],
      activeRules: [
        makeRule({ id: 'a', percentBps: 2000, compoundMode: DiscountCompoundModeENUM.ADDITIVE, applyOrder: 10 }),
        makeRule({ id: 'b', percentBps: 1000, compoundMode: DiscountCompoundModeENUM.ADDITIVE, applyOrder: 20 }),
      ],
    });
    expect(additive.totalDiscountCents).toBe(3000n);
    expect(additive.totalCents).toBe(7000n);

    // EXCLUSIVE wins even if smaller
    const exclusive = svc.applyDiscountsToLines({
      lines: [line],
      activeRules: [
        makeRule({ id: 'a', percentBps: 5000, stackingMode: DiscountStackingModeENUM.STACKABLE }),
        makeRule({ id: 'e', percentBps: 1000, stackingMode: DiscountStackingModeENUM.EXCLUSIVE }),
      ],
    });
    expect(exclusive.totalDiscountCents).toBe(1000n);

    // BEST_ONLY beats smaller stackable
    const bestOnly = svc.applyDiscountsToLines({
      lines: [line],
      activeRules: [
        makeRule({ id: 'a', percentBps: 1000, stackingMode: DiscountStackingModeENUM.STACKABLE }),
        makeRule({ id: 'best', percentBps: 4000, stackingMode: DiscountStackingModeENUM.BEST_ONLY }),
      ],
    });
    expect(bestOnly.totalDiscountCents).toBe(4000n);

    // Period & lifetime caps + invoice ALL_CHARGES with minSubtotalCents
    const capped = svc.applyDiscountsToLines({
      lines: [line],
      activeRules: [
        makeRule({ id: 'cap1', percentBps: 5000, maxDiscountCentsPerPeriod: 2000n }),
        makeRule({
          id: 'inv',
          discountType: DiscountTypeENUM.FIXED_AMOUNT,
          percentBps: null,
          amountCents: 1500n,
          scopeType: DiscountScopeTypeENUM.ALL_CHARGES,
          scopeTargets: {},
          minSubtotalCents: 5000n,
          maxTotalDiscountCents: 1000n,
        }),
      ],
      lifetimeAppliedById: new Map([['inv', 600n]]),
    });
    expect(capped.totalDiscountCents).toBe(2400n); // $20 period cap + $4 remaining lifetime cap
    expect(capped.totalCents).toBe(7600n);
    expect(capped.discountBreakdown.some((b) => b.capReached)).toBe(true);

    // Floor at $0
    const floored = svc.applyDiscountsToLines({
      lines: [line],
      activeRules: [makeRule({ id: 'huge', discountType: DiscountTypeENUM.FIXED_AMOUNT, percentBps: null, amountCents: 50000n })],
    });
    expect(floored.totalCents).toBe(0n);
    expect(floored.totalDiscountCents).toBe(10000n);
  });

  it('applies opt-in REDUCE_CREDITS and CREDIT_OVERAGE discounts and formats bonus line annotations', () => {
    const meterBillingOnly = makeRule({ id: 'bo', percentBps: 5000, creditImpact: DiscountCreditImpactENUM.BILLING_ONLY });
    const meterReduce = makeRule({ id: 'rc', percentBps: 2500, creditImpact: DiscountCreditImpactENUM.REDUCE_CREDITS });
    expect(svc.applyCreditDiscountMicro(1_000_000n, [meterBillingOnly], { scope: 'METER', meterSlug: 'api-calls' })).toBe(1_000_000n);
    expect(svc.applyCreditDiscountMicro(1_000_000n, [meterBillingOnly, meterReduce], { scope: 'METER', meterSlug: 'api-calls' })).toBe(750_000n);

    const overage = makeRule({ id: 'ov', scopeType: DiscountScopeTypeENUM.CREDIT_OVERAGE, scopeTargets: {}, percentBps: 2000 });
    expect(svc.applyCreditDiscountMicro(1_000_000n, [overage], { scope: 'CREDIT_OVERAGE' })).toBe(800_000n);

    const bonus = svc.formatBonusAppliedLine(makeRule({ discountType: DiscountTypeENUM.BONUS_UNITS }), 2_500_000n, 500n);
    expect(bonus.bonusQuantityDecimal).toBe('2.5');
    expect(bonus.amountUsd).toBe('$5.00');
  });
});
