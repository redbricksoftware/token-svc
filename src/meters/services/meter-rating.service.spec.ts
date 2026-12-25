import { BadRequestException } from '@nestjs/common';
import { PricingModelENUM } from '@redbricksoftware/token-svc-sdk/types';
import { formatMicroToDecimal, parseDecimalToMicro, rateQuantityMicro } from './meter-rating.service.js';

describe('meter-rating.service', () => {
  it('parses and formats exact micro-units including fractional outcomes and hours', () => {
    expect(parseDecimalToMicro('1')).toBe(1_000_000n);
    expect(parseDecimalToMicro('0.1')).toBe(100_000n);
    expect(parseDecimalToMicro('1.5')).toBe(1_500_000n);
    expect(parseDecimalToMicro('0.000001')).toBe(1n);

    expect(formatMicroToDecimal(1_000_000n)).toBe('1');
    expect(formatMicroToDecimal(100_000n)).toBe('0.1');
    expect(formatMicroToDecimal(1_500_000n)).toBe('1.5');
    expect(formatMicroToDecimal(1n)).toBe('0.000001');

    expect(() => parseDecimalToMicro('-1')).toThrow(BadRequestException);
    expect(() => parseDecimalToMicro('1.1234567')).toThrow(BadRequestException);
    expect(() => parseDecimalToMicro('abc')).toThrow(BadRequestException);
  });

  it('rates PER_UNIT with credit peg conversion', () => {
    // $20.00 per unit = 2_000_000_000 micro-cents per unit; 1.5 units = $30.00
    const res = rateQuantityMicro(
      1_500_000n,
      {
        pricingModel: PricingModelENUM.PER_UNIT,
        unitPriceMicroCents: 2_000_000_000n,
        packageSizeMicro: null,
        tiers: null,
      },
      1_000_000n, // $0.01/credit
    );
    expect(res.totalCents).toBe(3000n);
    expect(res.creditsMicro).toBe(3_000_000_000n);
  });

  it('rates PACKAGE rounding up to full blocks', () => {
    // 250 units at $5 per 100-unit package => 3 packages => $15 (1500 cents)
    const res = rateQuantityMicro(250_000_000n, {
      pricingModel: PricingModelENUM.PACKAGE,
      unitPriceMicroCents: 500_000_000n,
      packageSizeMicro: 100_000_000n,
      tiers: null,
    });
    expect(res.totalCents).toBe(1500n);
  });

  it('rates GRADUATED marginal tiers with optional flat fee', () => {
    // First 10 @ $1.00, next 10 @ $0.50, remainder @ $0.25 + $2.00 flat fee
    const card = {
      pricingModel: PricingModelENUM.GRADUATED,
      unitPriceMicroCents: 0n,
      packageSizeMicro: null,
      tiers: [
        { upToUnitsMicro: '10000000', unitPriceMicroCents: '100000000' }, // 10 * $1 = $10
        { upToUnitsMicro: '20000000', unitPriceMicroCents: '50000000' }, // 10 * $0.50 = $5
        { upToUnitsMicro: null, unitPriceMicroCents: '25000000', flatFeeCents: '200' }, // 5 * $0.25 + $2 = $3.25
      ],
    };
    const res = rateQuantityMicro(25_000_000n, card);
    expect(res.totalCents).toBe(1825n);
  });

  it('rates VOLUME tier across all units', () => {
    const card = {
      pricingModel: PricingModelENUM.VOLUME,
      unitPriceMicroCents: 0n,
      packageSizeMicro: null,
      tiers: [
        { upToUnitsMicro: '10000000', unitPriceMicroCents: '100000000' },
        { upToUnitsMicro: null, unitPriceMicroCents: '60000000' },
      ],
    };
    // 15 units hits second tier => 15 * $0.60 = $9.00
    expect(rateQuantityMicro(15_000_000n, card).totalCents).toBe(900n);
  });

  it('applies includedQuantityMicro free tier before rating across models', () => {
    const card = {
      pricingModel: PricingModelENUM.PER_UNIT,
      unitPriceMicroCents: 100_000_000n, // $1.00/unit
      packageSizeMicro: null,
      includedQuantityMicro: 10_000_000n, // 10 free units
      tiers: null,
    };

    // Within free tier => $0.00
    const under = rateQuantityMicro(7_500_000n, card);
    expect(under.includedQuantityMicro).toBe(10_000_000n);
    expect(under.billableQuantityMicro).toBe(0n);
    expect(under.totalCents).toBe(0n);

    // 12.5 units with 10 free => 2.5 billable => $2.50
    const over = rateQuantityMicro(12_500_000n, card);
    expect(over.billableQuantityMicro).toBe(2_500_000n);
    expect(over.totalCents).toBe(250n);
  });

  it('applies minimumChargeCents floor and maximumChargeCents ceiling commitments', () => {
    const card = {
      pricingModel: PricingModelENUM.GRADUATED,
      unitPriceMicroCents: 0n,
      packageSizeMicro: null,
      includedQuantityMicro: 5_000_000n, // 5 free units
      minimumChargeCents: 500n, // $5.00 min
      maximumChargeCents: 2000n, // $20.00 max
      tiers: [
        { upToUnitsMicro: '10000000', unitPriceMicroCents: '200000000' }, // $2/unit
        { upToUnitsMicro: null, unitPriceMicroCents: '100000000' }, // $1/unit
      ],
    };

    // 0 units still pays $5.00 min
    expect(rateQuantityMicro(0n, card).totalCents).toBe(500n);
    // 6 units -> 1 billable @ $2 = $2 -> floored to $5.00
    expect(rateQuantityMicro(6_000_000n, card).totalCents).toBe(500n);
    // 10 units -> 5 billable @ $2 = $10 (within [5, 20])
    expect(rateQuantityMicro(10_000_000n, card).totalCents).toBe(1000n);
    // 50 units -> 45 billable -> $20 + $35 = $55 -> capped at $20.00
    expect(rateQuantityMicro(50_000_000n, card).totalCents).toBe(2000n);
  });
});
