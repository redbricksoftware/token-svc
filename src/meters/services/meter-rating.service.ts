import { BadRequestException } from '@nestjs/common';
import { PricingModelENUM, type PricingTierDTO } from '@redbricksoftware/token-svc-sdk/types';
import { MICRO_CREDITS_PER_CREDIT, roundDiv } from '../../credit/shared/credit.helpers.js';
import { MICROS_PER_CENT, microCentsToCentsCeil } from '../../shared/money.helpers.js';

export const MICRO_UNITS_PER_UNIT = 1_000_000n;

/**
 * Parses a non-negative decimal string (up to 6 decimal places) into exact bigint micro-units.
 * Examples: "1" -> 1_000_000n, "0.1" -> 100_000n, "1.5" -> 1_500_000n.
 */
export function parseDecimalToMicro(raw: string, field = 'quantity'): bigint {
  if (typeof raw !== 'string') {
    throw new BadRequestException(`${field} must be a non-negative decimal string`);
  }
  const trimmed = raw.trim();
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(trimmed);
  if (!match) {
    throw new BadRequestException(`${field} must be a non-negative decimal with at most 6 fractional digits`);
  }
  const whole = BigInt(match[1]);
  const fracStr = (match[2] ?? '').padEnd(6, '0');
  const frac = fracStr ? BigInt(fracStr) : 0n;
  return whole * MICRO_UNITS_PER_UNIT + frac;
}

/**
 * Formats bigint micro-units to a clean decimal string without trailing fractional zeroes.
 * Examples: 1_000_000n -> "1", 100_000n -> "0.1", 1_500_000n -> "1.5".
 */
export function formatMicroToDecimal(micro: bigint): string {
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const whole = abs / MICRO_UNITS_PER_UNIT;
  const frac = abs % MICRO_UNITS_PER_UNIT;
  if (frac === 0n) return `${neg ? '-' : ''}${whole.toString()}`;
  const fracStr = frac.toString().padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole.toString()}.${fracStr}`;
}

export interface RateableCard {
  pricingModel: PricingModelENUM;
  unitPriceMicroCents: bigint;
  packageSizeMicro: bigint | null;
  includedQuantityMicro?: bigint;
  minimumChargeCents?: bigint | null;
  maximumChargeCents?: bigint | null;
  tiers: PricingTierDTO[] | null;
}

export interface RatingResult {
  includedQuantityMicro: bigint;
  billableQuantityMicro: bigint;
  totalMicroCents: bigint;
  totalCents: bigint;
  effectiveUnitPriceMicroCents: bigint;
  creditsMicro: bigint;
}

function parseTierCap(tier: PricingTierDTO): bigint | null {
  if (tier.upToUnitsMicro === null || tier.upToUnitsMicro === undefined) return null;
  return BigInt(tier.upToUnitsMicro);
}

function sortedTiers(tiers: PricingTierDTO[] | null): PricingTierDTO[] {
  if (!tiers || tiers.length === 0) return [];
  return [...tiers].sort((a, b) => {
    const ca = parseTierCap(a);
    const cb = parseTierCap(b);
    if (ca === null && cb === null) return 0;
    if (ca === null) return 1;
    if (cb === null) return -1;
    return ca < cb ? -1 : ca > cb ? 1 : 0;
  });
}

function centsToMicro(cents: string | undefined): bigint {
  if (!cents) return 0n;
  return BigInt(cents) * MICROS_PER_CENT;
}

export function rateQuantityMicro(
  quantityMicro: bigint,
  card: RateableCard,
  creditPegMicroCents: bigint | null = null,
): RatingResult {
  if (quantityMicro < 0n) {
    throw new BadRequestException('quantity must be non-negative');
  }

  const includedQuantityMicro = card.includedQuantityMicro ?? 0n;
  if (includedQuantityMicro < 0n) {
    throw new BadRequestException('includedQuantityMicro must be non-negative');
  }
  const billableQuantityMicro = quantityMicro > includedQuantityMicro ? quantityMicro - includedQuantityMicro : 0n;

  let totalMicroCents = 0n;

  switch (card.pricingModel) {
    case PricingModelENUM.PER_UNIT: {
      totalMicroCents = roundDiv(billableQuantityMicro * card.unitPriceMicroCents, MICRO_UNITS_PER_UNIT);
      break;
    }
    case PricingModelENUM.PACKAGE: {
      const pkgSize = card.packageSizeMicro ?? MICRO_UNITS_PER_UNIT;
      if (pkgSize <= 0n) throw new BadRequestException('packageSizeMicro must be positive');
      if (billableQuantityMicro === 0n) {
        totalMicroCents = 0n;
      } else {
        const packages = (billableQuantityMicro + pkgSize - 1n) / pkgSize;
        totalMicroCents = packages * card.unitPriceMicroCents;
      }
      break;
    }
    case PricingModelENUM.GRADUATED: {
      const ordered = sortedTiers(card.tiers);
      let prevCap = 0n;
      for (const tier of ordered) {
        if (billableQuantityMicro <= prevCap) break;
        const cap = parseTierCap(tier);
        const upper = cap === null ? billableQuantityMicro : billableQuantityMicro < cap ? billableQuantityMicro : cap;
        const slice = upper - prevCap;
        if (slice > 0n) {
          totalMicroCents += roundDiv(slice * BigInt(tier.unitPriceMicroCents), MICRO_UNITS_PER_UNIT);
          totalMicroCents += centsToMicro(tier.flatFeeCents);
        }
        if (cap === null) break;
        prevCap = cap;
      }
      break;
    }
    case PricingModelENUM.VOLUME: {
      const ordered = sortedTiers(card.tiers);
      if (billableQuantityMicro > 0n && ordered.length > 0) {
        const matched =
          ordered.find((t) => {
            const cap = parseTierCap(t);
            return cap === null || billableQuantityMicro <= cap;
          }) ?? ordered[ordered.length - 1]!;
        totalMicroCents = roundDiv(billableQuantityMicro * BigInt(matched.unitPriceMicroCents), MICRO_UNITS_PER_UNIT);
        totalMicroCents += centsToMicro(matched.flatFeeCents);
      }
      break;
    }
  }

  if (card.minimumChargeCents !== null && card.minimumChargeCents !== undefined) {
    const minMicro = card.minimumChargeCents * MICROS_PER_CENT;
    if (totalMicroCents < minMicro) totalMicroCents = minMicro;
  }
  if (card.maximumChargeCents !== null && card.maximumChargeCents !== undefined) {
    const maxMicro = card.maximumChargeCents * MICROS_PER_CENT;
    if (totalMicroCents > maxMicro) totalMicroCents = maxMicro;
  }

  const totalCents = totalMicroCents === 0n ? 0n : microCentsToCentsCeil(totalMicroCents);
  const effectiveUnitPriceMicroCents =
    quantityMicro === 0n ? card.unitPriceMicroCents : roundDiv(totalMicroCents * MICRO_UNITS_PER_UNIT, quantityMicro);
  const creditsMicro =
    creditPegMicroCents !== null && creditPegMicroCents > 0n
      ? roundDiv(totalMicroCents * MICRO_CREDITS_PER_CREDIT, creditPegMicroCents)
      : 0n;

  return {
    includedQuantityMicro,
    billableQuantityMicro,
    totalMicroCents,
    totalCents,
    effectiveUnitPriceMicroCents,
    creditsMicro,
  };
}
