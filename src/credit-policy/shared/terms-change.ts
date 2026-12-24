import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { resolveBillingPeriod } from '../../shared/credit-period.helpers.js';

export interface BillingTerms {
  billingMode: BillingModeENUM;
  billingPeriod: CreditBillingPeriodENUM;
  allotmentCredits: bigint;
  overageCapCredits: bigint | null;
  rolloverPercent: number;
  negotiatedOverageRateMicroCents: bigint | null;
}

/** The terms last written, and the ones that still hold until a billing period switch takes effect. */
export type TermsState = BillingTerms & { prior: PriorTerms | null };

export interface PriorTerms {
  until: Date;
  terms: BillingTerms;
}

/** The terms that hold at `at`. Everything that grants, limits or bills must read them through here. */
export function termsInForce<T extends { prior?: PriorTerms | null }>(policy: T, at: Date): T {
  return policy.prior && at < policy.prior.until ? { ...policy, ...policy.prior.terms } : policy;
}

/**
 * What an edit of billing terms leaves in the policy row.
 *
 * Without a period switch the edit holds at once. A switch waits until the running
 * period has ended AND a period of the new length begins, so that no day is
 * covered by two allotments: monthly to quarterly in February starts in April.
 * The other terms wait with it, except the overage limit (mode and cap), which
 * always holds at once (D41): a customer who is stopped can be helped, and a
 * mistake undone. So while a switch waits, `prior` and the terms last written
 * have the same limit.
 *
 * `started` is false while no period has begun under the present terms.
 */
export function planTermsChange(policy: TermsState, change: Partial<BillingTerms>, now: Date, started: boolean): TermsState {
  const { prior: _prior, ...written } = policy;
  const inForce: BillingTerms = termsInForce(policy, now);
  const current = pickTerms(inForce);
  // Going back to the running period drops the pending terms, the allotment included.
  const next = { ...(change.billingPeriod === current.billingPeriod ? current : pickTerms(written)), ...change };
  if (!started || next.billingPeriod === current.billingPeriod) return { ...next, prior: null };

  const ends = [current.billingPeriod, next.billingPeriod].map((p) => resolveBillingPeriod(p, now).periodEnd.getTime());
  return { ...next, prior: { until: new Date(Math.max(...ends)), terms: { ...current, billingMode: next.billingMode, overageCapCredits: next.overageCapCredits } } };
}

function pickTerms(t: BillingTerms): BillingTerms {
  const { billingMode, billingPeriod, allotmentCredits, overageCapCredits, rolloverPercent, negotiatedOverageRateMicroCents } = t;
  return { billingMode, billingPeriod, allotmentCredits, overageCapCredits, rolloverPercent, negotiatedOverageRateMicroCents };
}
