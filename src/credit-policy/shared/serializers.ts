import { TokenBudgetBlockerENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { CreditVerdictDTO } from '@redbricksoftware/token-svc-sdk/types';
import type { CreditPolicyDTO } from '@redbricksoftware/token-svc-sdk/types';
import type { CreditVerdict } from '../services/credit-gate.service.js';
import type { CreditReserveResult } from '../services/credit-reservation.service.js';
import type { LatestMeteringChange, ResolvedCreditPolicy } from '../services/credit-policy.service.js';
import type { ReserveCreditResponseDTO } from '../dto/reserve-credit-response.dto.js';

/**
 * bigint -> string at the response boundary, shared by the admin credit/check
 * route and the org credit/balance route (both wrap the same
 * `CreditGateService.creditVerdict` call). `blockedBy` widens from the
 * internal `'CREDITS' | 'BILLING' | null` union to the wire
 * `TokenBudgetBlockerENUM` (Task 5's documented convention — see
 * credit-gate.service.ts; F2 Task 4 added 'BILLING').
 */
export function toCreditVerdictDTO(v: CreditVerdict): CreditVerdictDTO {
  return {
    configured: v.configured,
    canProceed: v.canProceed,
    blockedBy: v.blockedBy === 'CREDITS' ? TokenBudgetBlockerENUM.CREDITS : v.blockedBy === 'BILLING' ? TokenBudgetBlockerENUM.BILLING : null,
    boundWindow: v.boundWindow,
    softCapExceeded: v.softCapExceeded,
    warnings: v.warnings,
    billingMode: v.billingMode,
    allotmentCredits: v.allotmentCredits.toString(),
    grantedCredits: v.grantedCredits.toString(),
    spentCredits: v.spentCredits.toString(),
    remainingCredits: v.remainingCredits.toString(),
    overageCapCredits: v.overageCapCredits === null ? null : v.overageCapCredits.toString(),
    effectiveLimitCredits: v.effectiveLimitCredits.toString(),
  };
}

/**
 * bigint -> string at the response boundary for the atomic reserve verdict
 * (TOK-BUG-002). Superset of toCreditVerdictDTO: adds the reservation handle +
 * held-credit sum.
 *
 * `blockedBy` needs no widening here — the reserve path speaks
 * CreditReserveBlockerENUM end-to-end (TOK-BUG-041). Its CREDITS/BILLING wire
 * strings are identical to TokenBudgetBlockerENUM's, so this is byte-compatible
 * with what consumers already parse; only genuinely-new refusal cases emit the
 * added values.
 */
export function toCreditReserveResponseDTO(r: CreditReserveResult): ReserveCreditResponseDTO {
  return {
    configured: r.configured,
    canProceed: r.canProceed,
    reservationId: r.reservationId,
    blockedBy: r.blockedBy,
    boundWindow: r.boundWindow,
    billingMode: r.billingMode,
    allotmentCredits: r.allotmentCredits.toString(),
    grantedCredits: r.grantedCredits.toString(),
    spentCredits: r.spentCredits.toString(),
    heldCredits: r.heldCredits.toString(),
    remainingCredits: r.remainingCredits.toString(),
    overageCapCredits: r.overageCapCredits === null ? null : r.overageCapCredits.toString(),
    effectiveLimitCredits: r.effectiveLimitCredits.toString(),
  };
}

/** bigint -> string at the response boundary for CreditPolicyService.getForOrg/upsert results: the terms as last written, and since when they hold (null: now). The overage limit, `billingMode` and `overageCapCredits`, always holds now (D41). */
export function toCreditPolicyDTO(
  p: ResolvedCreditPolicy,
  now = new Date(),
  latestMeteringChange: LatestMeteringChange | null = null,
): CreditPolicyDTO & {
  termsEffectiveAt: string | null;
  metering?: string;
  meteringReason: string | null;
  meteringChangedAt: string | null;
  meteringChangedBy: string | null;
} {
  return {
    orgId: p.orgId,
    termsEffectiveAt: p.prior && now < p.prior.until ? p.prior.until.toISOString() : null,
    billingMode: p.billingMode,
    billingPeriod: p.billingPeriod,
    allotmentCredits: p.allotmentCredits.toString(),
    overageCapCredits: p.overageCapCredits === null ? null : p.overageCapCredits.toString(),
    rolloverPercent: p.rolloverPercent,
    thresholdPercents: p.thresholdPercents,
    negotiatedOverageRateMicroCents: p.negotiatedOverageRateMicroCents === null ? null : p.negotiatedOverageRateMicroCents.toString(),
    dailyCutoffCredits: p.dailyCutoffCredits === null ? null : p.dailyCutoffCredits.toString(),
    weeklyCutoffCredits: p.weeklyCutoffCredits === null ? null : p.weeklyCutoffCredits.toString(),
    dailyWarningCredits: p.dailyWarningCredits === null ? null : p.dailyWarningCredits.toString(),
    weeklyWarningCredits: p.weeklyWarningCredits === null ? null : p.weeklyWarningCredits.toString(),
    ...(p.metering !== undefined ? { metering: p.metering } : {}),
    meteringReason: latestMeteringChange?.reason ?? null,
    meteringChangedAt: latestMeteringChange?.changedAt ? latestMeteringChange.changedAt.toISOString() : null,
    meteringChangedBy: latestMeteringChange?.changedBy ?? null,
    ...(p.outagePolicy !== undefined ? { outagePolicy: p.outagePolicy } : {}),
    ...(p.degradedCapCreditsMicro !== undefined
      ? { degradedCapCreditsMicro: p.degradedCapCreditsMicro === null ? null : p.degradedCapCreditsMicro.toString() }
      : {}),
  };
}
