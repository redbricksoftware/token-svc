import { MICRO_CREDITS_PER_CREDIT } from '../../credit/shared/credit.helpers.js';
import { centsToUsdString, MICROS_PER_CENT } from '../../shared/money.helpers.js';

export interface FormattedMoney {
  usd: string;
  cents: string;
  microCents?: string;
}

export interface FormattedCredits {
  credits: string;
  microCredits: string;
}

export interface FormattedQuantity {
  decimal: string;
  microUnits: string;
}

function toBigIntSafe(value: bigint | string | number): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  return BigInt(value);
}

/**
 * Formats a micro-unit bigint (`1 = 1_000_000n`) as a clean decimal string
 * without trailing fractional zeroes. Pure bigint — never coerces to JS number.
 */
export function formatBigintMicroDecimal(micro: bigint | string, scale: bigint = 1_000_000n, decimals = 6): string {
  const v = toBigIntSafe(micro);
  const sign = v < 0n ? '-' : '';
  const abs = v < 0n ? -v : v;
  const whole = abs / scale;
  const frac = abs % scale;
  if (frac === 0n) return `${sign}${whole.toString()}`;
  const fracStr = frac.toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${sign}${whole.toString()}.${fracStr}`;
}

/**
 * Formats a `cents` bigint into exact `{ usd, cents }` strings so LLMs never
 * perform division or floating-point arithmetic on billing integers.
 */
export function formatCents(cents: bigint | string): FormattedMoney {
  const c = toBigIntSafe(cents);
  return {
    usd: centsToUsdString(c),
    cents: c.toString(),
  };
}

/**
 * Formats a `microCents` bigint (`1¢ = 1_000_000n µ¢`) into exact USD string
 * (with up to 8 fractional dollar digits when sub-cent precision exists),
 * whole cents string, and exact microCents string.
 */
export function formatMicroCents(microCents: bigint | string): FormattedMoney {
  const mc = toBigIntSafe(microCents);
  const sign = mc < 0n ? '-' : '';
  const abs = mc < 0n ? -mc : mc;
  const microsPerDollar = MICROS_PER_CENT * 100n;
  const wholeDollars = abs / microsPerDollar;
  const remMicros = abs % microsPerDollar;
  const cents = mc / MICROS_PER_CENT;

  let usd: string;
  if (remMicros === 0n) {
    usd = `${sign}$${wholeDollars.toString()}.00`;
  } else {
    const fracFull = remMicros.toString().padStart(8, '0');
    const trimmed = fracFull.replace(/0+$/, '');
    const padded = trimmed.length < 2 ? trimmed.padEnd(2, '0') : trimmed;
    usd = `${sign}$${wholeDollars.toString()}.${padded}`;
  }

  return {
    usd,
    cents: cents.toString(),
    microCents: mc.toString(),
  };
}

export function formatMicroCredits(microCredits: bigint | string): FormattedCredits {
  const v = toBigIntSafe(microCredits);
  return {
    credits: formatBigintMicroDecimal(v, MICRO_CREDITS_PER_CREDIT, 6),
    microCredits: v.toString(),
  };
}

export function formatWholeCredits(credits: bigint | string): FormattedCredits {
  const v = toBigIntSafe(credits);
  return {
    credits: v.toString(),
    microCredits: (v * MICRO_CREDITS_PER_CREDIT).toString(),
  };
}

export function formatMicroUnits(microUnits: bigint | string): FormattedQuantity {
  const v = toBigIntSafe(microUnits);
  return {
    decimal: formatBigintMicroDecimal(v, 1_000_000n, 6),
    microUnits: v.toString(),
  };
}
