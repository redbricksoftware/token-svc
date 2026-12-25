import { formatBigintMicroDecimal, formatCents, formatMicroCents, formatMicroCredits, formatMicroUnits, formatWholeCredits } from './ai-money.formatter.js';

describe('ai-money.formatter', () => {
  it('formats whole cents without losing bigint precision', () => {
    expect(formatCents(12345n)).toEqual({ usd: '$123.45', cents: '12345' });
    expect(formatCents(-50n)).toEqual({ usd: '-$0.50', cents: '-50' });
    expect(formatCents('999999999999999999')).toEqual({ usd: '$9999999999999999.99', cents: '999999999999999999' });
  });

  it('formats micro-cents with exact sub-cent USD representation', () => {
    expect(formatMicroCents(1_000_000n)).toEqual({ usd: '$0.01', cents: '1', microCents: '1000000' });
    expect(formatMicroCents(1_500_000n)).toEqual({ usd: '$0.015', cents: '1', microCents: '1500000' });
    expect(formatMicroCents(0n)).toEqual({ usd: '$0.00', cents: '0', microCents: '0' });
  });

  it('formats micro-credits and whole credits cleanly', () => {
    expect(formatMicroCredits(2_500_000n)).toEqual({ credits: '2.5', microCredits: '2500000' });
    expect(formatWholeCredits(42n)).toEqual({ credits: '42', microCredits: '42000000' });
  });

  it('formats micro-units and trims trailing fractional zeroes', () => {
    expect(formatMicroUnits(1_250_000n)).toEqual({ decimal: '1.25', microUnits: '1250000' });
    expect(formatBigintMicroDecimal(5_000_000n)).toBe('5');
  });
});
