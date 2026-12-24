import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { startOfMonthUTC, startOfYearUTC } from './period.helpers.js';

export interface BillingPeriodResolution {
  periodKey: string;
  periodStart: Date;
  periodEnd: Date;
  nextPeriodKey: string;
  nextPeriodStart: Date;
  nextPeriodEnd: Date;
}

interface PeriodSlice {
  start: Date;
  end: Date;
  key: string;
}

function monthly(at: Date): PeriodSlice {
  const start = startOfMonthUTC(at);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  const key = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
  return { start, end, key };
}

function quarterly(at: Date): PeriodSlice {
  const y = at.getUTCFullYear();
  const q = Math.floor(at.getUTCMonth() / 3); // 0..3
  const start = new Date(Date.UTC(y, q * 3, 1));
  const end = new Date(Date.UTC(y, q * 3 + 3, 1));
  const key = `${y}-Q${q + 1}`;
  return { start, end, key };
}

function annually(at: Date): PeriodSlice {
  const start = startOfYearUTC(at);
  const end = new Date(Date.UTC(start.getUTCFullYear() + 1, 0, 1));
  return { start, end, key: String(start.getUTCFullYear()) };
}

function slice(period: CreditBillingPeriodENUM, at: Date): PeriodSlice {
  switch (period) {
    case CreditBillingPeriodENUM.MONTHLY:
      return monthly(at);
    case CreditBillingPeriodENUM.QUARTERLY:
      return quarterly(at);
    case CreditBillingPeriodENUM.ANNUALLY:
      return annually(at);
  }
}

export function resolveBillingPeriod(period: CreditBillingPeriodENUM, at: Date): BillingPeriodResolution {
  const cur = slice(period, at);
  // The current period's `end` is the first instant of the next period — slice it to get next bounds/key.
  const next = slice(period, cur.end);
  return {
    periodKey: cur.key,
    periodStart: cur.start,
    periodEnd: cur.end,
    nextPeriodKey: next.key,
    nextPeriodStart: next.start,
    nextPeriodEnd: next.end,
  };
}

/**
 * Idempotency key for the PLAN_ALLOTMENT grant that opens a billing period.
 * Shared by D's `PeriodCloseService` (the daily cron / self-heal path — see
 * its own doc comment) and C's `StripeWebhookService` (`invoice.paid`, the
 * primary trigger once billing exists): whichever caller lands first wins
 * the race via `CreditGrantService.grant()`'s partial-unique-index insert on
 * `(org_id, idempotency_key)`; the other call observes the same
 * already-applied state and no-ops. The two callers MUST derive `periodKey`
 * from the same source (`resolveBillingPeriod` above) and pass it through
 * this one function — never inline the `allotment:` template string at a
 * call site.
 */
export function planAllotmentIdempotencyKey(orgId: string, periodKey: string): string {
  return `allotment:${orgId}:${periodKey}`;
}

/** First instant of the period a key names, read from the key's own format (`2026-07`, `2026-Q3`, `2026`); null for anything else. */
export function periodKeyStart(periodKey: string): Date | null {
  const m = /^(\d{4})(?:-(?:Q([1-4])|(0[1-9]|1[0-2])))?$/.exec(periodKey);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), m[2] ? (Number(m[2]) - 1) * 3 : m[3] ? Number(m[3]) - 1 : 0, 1));
}
