// MONEY INVARIANT: cents are `bigint` everywhere in this service and are
// serialized as decimal strings on the wire. NEVER coerce a cents value to a JS
// `number` (Number(...), unary +, parseInt, JSON of a number, arithmetic with a
// number literal): Number can only exactly represent integers up to 2^53-1, so a
// large aggregate balance would silently lose precision and corrupt billing.
// Keep all arithmetic in bigint; format for display via centsToUsdString below.
/** Micro-cents in one cent. Exported for the R1 PLATFORM credit charge, which
 *  converts a whole-cent cost back into micro-cents before applying the peg. */
export const MICROS_PER_CENT = 1_000_000n;

export function microCentsToCentsCeil(microCents: bigint): bigint {
  if (microCents <= 0n) return 0n;
  return (microCents + MICROS_PER_CENT - 1n) / MICROS_PER_CENT;
}

export interface TokenCounts {
  inputTokens: bigint;
  outputTokens: bigint;
  cacheWriteTokens: bigint;
  cacheReadTokens: bigint;
}

export interface PriceRates {
  inputMicroCentsPerToken: bigint;
  outputMicroCentsPerToken: bigint;
  cacheWriteMicroCentsPerToken: bigint;
  cacheReadMicroCentsPerToken: bigint;
  /** Per audio-second rate (micro-cents) for STT models. Optional; 0 for token models. */
  audioSecondMicroCents?: bigint;
  /** Per-character rate (micro-cents) for TTS models. Optional; 0 for token models. */
  charMicroCents?: bigint;
}

/** Non-token billable units carried by an STT / TTS usage event. */
export interface NonTokenUnits {
  /** Audio duration in seconds (fractional allowed) — STT. */
  durationSec?: number;
  /** Character count — TTS. */
  characterCount?: bigint;
}

export function costFromTokens(t: TokenCounts, p: PriceRates): bigint {
  return costFromUsage(t, p);
}

/** The cost of a usage event in whole cents, rounded up. */
export function costFromUsage(t: TokenCounts, p: PriceRates, units?: NonTokenUnits): bigint {
  return microCentsToCentsCeil(microCentsFromUsage(t, p, units));
}

/**
 * Cost in micro-cents for a usage event that may carry tokens AND/OR non-token
 * units (audio-seconds, characters). All arithmetic stays in bigint micro-cents
 * — never a JS number — per the MONEY INVARIANT above.
 *
 * Audio uses millisecond precision: `rate(µ¢/s) × seconds` is evaluated as
 * `rate × round(seconds×1000) / 1000` so a fractional duration (e.g. 12.5 s) is
 * costed exactly without ever leaving bigint for the money value.
 */
export function microCentsFromUsage(t: TokenCounts, p: PriceRates, units?: NonTokenUnits): bigint {
  let totalMicros = t.inputTokens * p.inputMicroCentsPerToken + t.outputTokens * p.outputMicroCentsPerToken + t.cacheWriteTokens * p.cacheWriteMicroCentsPerToken + t.cacheReadTokens * p.cacheReadMicroCentsPerToken;

  if (units?.durationSec != null && p.audioSecondMicroCents) {
    const ms = BigInt(Math.round(units.durationSec * 1000));
    totalMicros += (p.audioSecondMicroCents * ms) / 1000n;
  }
  if (units?.characterCount != null && p.charMicroCents) {
    totalMicros += p.charMicroCents * units.characterCount;
  }
  return totalMicros;
}

export function centsToUsdString(cents: bigint): string {
  const sign = cents < 0n ? '-' : '';
  const abs = cents < 0n ? -cents : cents;
  const dollars = abs / 100n;
  const remainder = abs % 100n;
  return `${sign}$${dollars.toString()}.${remainder.toString().padStart(2, '0')}`;
}
