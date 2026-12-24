import { MICRO_CREDITS_PER_CREDIT, roundDiv } from '../shared/credit.helpers.js';

export interface CreditRateCardRates {
  inPerCredit: number;
  outPerCredit: number;
  cacheReadPerCredit: number;
  cacheWritePerCredit: number;
}

export interface TokenUsage {
  inputTokens: number | bigint;
  outputTokens: number | bigint;
  cacheReadTokens: number | bigint;
  cacheWriteTokens: number | bigint;
}

export interface TokenMix {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ModelPriceMicroCents {
  inputMicroCentsPerToken: number;
  outputMicroCentsPerToken: number;
  cacheReadMicroCentsPerToken: number;
  cacheWriteMicroCentsPerToken: number;
}

export interface MarginReadout {
  costPerCreditMicroCents: { input: number; output: number; cacheRead: number; cacheWrite: number };
  perTypeMarginBps: { input: number; output: number; cacheRead: number; cacheWrite: number };
  blendedMarginBps: number;
}

export const DEFAULT_REFERENCE_MIX: TokenMix = {
  inputTokens: 5000,
  outputTokens: 1000,
  cacheReadTokens: 2000,
  cacheWriteTokens: 500,
};

const BPS = 10_000;

const toTokenBigInt = (v: number | bigint): bigint => (typeof v === 'bigint' ? v : BigInt(Math.trunc(v)));

/**
 * Exact rational credit conversion in bigint micro-credits, rounded half-up ONCE at the end:
 * credits = in/inPerCredit + out/outPerCredit + cacheRead/cacheReadPerCredit + cacheWrite/cacheWritePerCredit
 */
export function creditsChargedMicro(usage: TokenUsage, rate: CreditRateCardRates): bigint {
  const terms: Array<[bigint, bigint]> = [
    [toTokenBigInt(usage.inputTokens), BigInt(rate.inPerCredit)],
    [toTokenBigInt(usage.outputTokens), BigInt(rate.outPerCredit)],
    [toTokenBigInt(usage.cacheReadTokens), BigInt(rate.cacheReadPerCredit)],
    [toTokenBigInt(usage.cacheWriteTokens), BigInt(rate.cacheWritePerCredit)],
  ];
  for (const [tokens, perCredit] of terms) {
    if (perCredit <= 0n) throw new Error('perCredit rate must be positive');
    if (tokens < 0n) throw new Error('token counts must be non-negative');
  }
  const denom = terms.reduce((acc, [, perCredit]) => acc * perCredit, 1n);
  let numer = 0n;
  for (const [tokens, perCredit] of terms) {
    numer += tokens * MICRO_CREDITS_PER_CREDIT * (denom / perCredit);
  }
  return roundDiv(numer, denom);
}

function marginBps(creditValueMicroCents: number, costPerCreditMicroCents: number): number {
  if (costPerCreditMicroCents <= 0) return Number.MAX_SAFE_INTEGER;
  return Math.round((creditValueMicroCents / costPerCreditMicroCents) * BPS);
}

export function marginFor(
  rate: CreditRateCardRates,
  price: ModelPriceMicroCents,
  creditValueMicroCents: number,
  referenceMix: TokenMix = DEFAULT_REFERENCE_MIX,
): MarginReadout {
  const cost = {
    input: rate.inPerCredit * price.inputMicroCentsPerToken,
    output: rate.outPerCredit * price.outputMicroCentsPerToken,
    cacheRead: rate.cacheReadPerCredit * price.cacheReadMicroCentsPerToken,
    cacheWrite: rate.cacheWritePerCredit * price.cacheWriteMicroCentsPerToken,
  };
  const perTypeMarginBps = {
    input: marginBps(creditValueMicroCents, cost.input),
    output: marginBps(creditValueMicroCents, cost.output),
    cacheRead: marginBps(creditValueMicroCents, cost.cacheRead),
    cacheWrite: marginBps(creditValueMicroCents, cost.cacheWrite),
  };
  const creditsMicro = creditsChargedMicro(referenceMix, rate);
  const revenueMicroCents = Number((creditsMicro * BigInt(creditValueMicroCents)) / MICRO_CREDITS_PER_CREDIT);
  const costMicroCents =
    referenceMix.inputTokens * price.inputMicroCentsPerToken +
    referenceMix.outputTokens * price.outputMicroCentsPerToken +
    referenceMix.cacheReadTokens * price.cacheReadMicroCentsPerToken +
    referenceMix.cacheWriteTokens * price.cacheWriteMicroCentsPerToken;
  const blendedMarginBps = costMicroCents <= 0 ? Number.MAX_SAFE_INTEGER : Math.round((revenueMicroCents / costMicroCents) * BPS);
  return { costPerCreditMicroCents: cost, perTypeMarginBps, blendedMarginBps };
}

/**
 * Checks whether every token type clears `marginFloorBps`.
 * If `marginFloorBps <= 0`, margin-floor gating is disabled and returns `true`.
 */
export function isAdmissible(
  rate: CreditRateCardRates,
  price: ModelPriceMicroCents,
  creditValueMicroCents: number,
  marginFloorBps: number,
): boolean {
  if (marginFloorBps <= 0) return true;
  const { perTypeMarginBps } = marginFor(rate, price, creditValueMicroCents);
  return (
    perTypeMarginBps.input >= marginFloorBps &&
    perTypeMarginBps.output >= marginFloorBps &&
    perTypeMarginBps.cacheRead >= marginFloorBps &&
    perTypeMarginBps.cacheWrite >= marginFloorBps
  );
}
