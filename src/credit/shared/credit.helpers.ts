/** 1 Credit = 1_000_000 micro-credits (exact integer summation, mirrors bigint micro-cents). */
export const MICRO_CREDITS_PER_CREDIT = 1_000_000n;

/** Round-half-up integer division for non-negative bigints. */
export function roundDiv(numer: bigint, denom: bigint): bigint {
  if (denom <= 0n) throw new Error('roundDiv denominator must be positive');
  if (numer < 0n) throw new Error('roundDiv expects non-negative numerator');
  return (numer + denom / 2n) / denom;
}

/** Client-facing spent credits: floor(micro / 1e6) — sub-credit remainder carries forward. */
export function floorToWholeCredits(spentMicro: bigint): bigint {
  if (spentMicro < 0n) throw new Error('spentMicro must be non-negative');
  return spentMicro / MICRO_CREDITS_PER_CREDIT;
}
