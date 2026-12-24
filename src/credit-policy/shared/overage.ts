import type { LimitChange, OverageTerms, Settlement } from '../../credit/shared/period-ledger.js';
import { overageAllowance } from '../services/credit-policy.service.js';

export interface OverageRunUp {
  credits: bigint;
  /** Negotiated rate in force when the last of it was run up; null when none was. */
  rateMicroCents: bigint | null;
}

/**
 * The overage to bill for a period: each part counts as far as the limit allowed it
 * when it was spent. `terms` and `paid` are what holds now; `changes` say what held
 * before. So a customer who cancels, or is moved to prepaid or a lower cap, still
 * pays for what was used, and what a trial ran over stays free after the first
 * payment.
 */
export function overageRunUp(billable: Settlement['billable'], changes: LimitChange[], terms: OverageTerms, paid: boolean): OverageRunUp {
  let credits = 0n;
  let rateMicroCents: bigint | null = null;
  for (const part of billable) {
    const later = changes.filter((c) => c.at > part.at);
    const then = later.find((c) => c.terms !== null)?.terms ?? terms;
    const allowance = overageAllowance(then, later.find((c) => c.wasPaid !== null)?.wasPaid ?? paid);
    const room = allowance === null ? part.credits : allowance - credits;
    if (room <= 0n) continue;
    credits += part.credits < room ? part.credits : room;
    rateMicroCents = then.negotiatedOverageRateMicroCents;
  }
  return { credits, rateMicroCents };
}
