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
});
