import { MICRO_CREDITS_PER_CREDIT, roundDiv, floorToWholeCredits } from './credit.helpers.js';

describe('credit.helpers', () => {
  it('defines the micro-credit scale', () => {
    expect(MICRO_CREDITS_PER_CREDIT).toBe(1_000_000n);
  });

  it('roundDiv rounds half up for positive integers', () => {
    expect(roundDiv(10n, 4n)).toBe(3n);
    expect(roundDiv(9n, 4n)).toBe(2n);
    expect(roundDiv(0n, 4n)).toBe(0n);
    expect(roundDiv(8n, 4n)).toBe(2n);
  });

  it('floorToWholeCredits floors micro-credits toward the client favor', () => {
    expect(floorToWholeCredits(9_320_000n)).toBe(9n);
    expect(floorToWholeCredits(999_999n)).toBe(0n);
    expect(floorToWholeCredits(1_000_000n)).toBe(1n);
  });
});
