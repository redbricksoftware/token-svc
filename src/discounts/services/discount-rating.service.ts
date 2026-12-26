import { Injectable } from '@nestjs/common';
import {
  ChargeKindENUM,
  DiscountCompoundModeENUM,
  DiscountCreditImpactENUM,
  DiscountDurationTypeENUM,
  DiscountScopeTypeENUM,
  DiscountStackingModeENUM,
  DiscountTypeENUM,
  OrgDiscountStatusENUM,
  type AppliedDiscountLineDTO,
  type AppliedDiscountSummaryDTO,
  type DiscountScopeTargetsDTO,
  type RatedLineItemDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { roundDiv } from '../../credit/shared/credit.helpers.js';
import { centsToUsdString } from '../../shared/money.helpers.js';
import { formatMicroToDecimal } from '../../meters/services/meter-rating.service.js';

export interface DiscountRule {
  id: string;
  code: string | null;
  name: string;
  discountType: DiscountTypeENUM;
  percentBps: number | null;
  amountCents: bigint | null;
  bonusQuantityMicro: bigint | null;
  overrideUnitPriceMicroCents: bigint | null;
  currency: string;
  scopeType: DiscountScopeTypeENUM;
  scopeTargets: DiscountScopeTargetsDTO;
  maxDiscountCentsPerPeriod: bigint | null;
  maxTotalDiscountCents: bigint | null;
  minSubtotalCents: bigint | null;
  stackingMode: DiscountStackingModeENUM;
  compoundMode: DiscountCompoundModeENUM;
  applyOrder: number;
  appliesToCustomRates: boolean;
  creditImpact: DiscountCreditImpactENUM;
  durationType: DiscountDurationTypeENUM;
  durationPeriods: number | null;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  status: OrgDiscountStatusENUM;
}

export interface RateableLineMeta {
  line: RatedLineItemDTO;
  meterSlug?: string;
  llmSlug?: string;
  modelSlug?: string;
  feeKind?: ChargeKindENUM;
  feeSku?: string;
  featureKey?: string | null;
  hasCustomRateCard?: boolean;
  /** Any pre-rating adjustment delta (e.g., BONUS_UNITS or FIXED_UNIT_PRICE) already reflected in line.totalCents. */
  preRatingGrossCents?: bigint;
  preRatingDiscounts?: AppliedDiscountLineDTO[];
}

export interface DiscountedSummaryResult {
  lines: RatedLineItemDTO[];
  subtotalGrossCents: bigint;
  totalDiscountCents: bigint;
  totalCents: bigint;
  discountBreakdown: AppliedDiscountSummaryDTO[];
}

function addMonthsUtc(date: Date, months: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const d = date.getUTCDate();
  const candidate = new Date(Date.UTC(y, m, d, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()));
  return candidate;
}

function computeElapsedMonthlyPeriods(effectiveFrom: Date, periodStart: Date): number {
  const yearDiff = periodStart.getUTCFullYear() - effectiveFrom.getUTCFullYear();
  const monthDiff = periodStart.getUTCMonth() - effectiveFrom.getUTCMonth();
  let idx = yearDiff * 12 + monthDiff;
  if (periodStart.getUTCDate() < effectiveFrom.getUTCDate()) idx -= 1;
  return idx;
}

export function isDiscountActiveInPeriod(rule: DiscountRule, from: Date, to: Date): boolean {
  if (rule.status !== OrgDiscountStatusENUM.ACTIVE) return false;
  if (rule.effectiveFrom >= to) return false;
  if (rule.effectiveTo && rule.effectiveTo <= from) return false;

  if (rule.durationType === DiscountDurationTypeENUM.ONE_TIME) {
    return rule.effectiveFrom >= from && rule.effectiveFrom < to;
  }

  if (rule.durationType === DiscountDurationTypeENUM.FIXED_PERIODS && rule.durationPeriods && rule.durationPeriods > 0) {
    const endByPeriods = addMonthsUtc(rule.effectiveFrom, rule.durationPeriods);
    if (from >= endByPeriods) return false;
    const elapsed = computeElapsedMonthlyPeriods(rule.effectiveFrom, from);
    if (elapsed >= rule.durationPeriods) return false;
  }

  return true;
}

export function matchesLineScope(rule: DiscountRule, meta: RateableLineMeta): boolean {
  if (meta.hasCustomRateCard && !rule.appliesToCustomRates) return false;
  const t = rule.scopeTargets ?? {};
  const kind = meta.line.kind;

  switch (rule.scopeType) {
    case DiscountScopeTypeENUM.ALL_CHARGES:
    case DiscountScopeTypeENUM.CREDIT_OVERAGE:
      return false; // handled separately
    case DiscountScopeTypeENUM.ALL_METERS:
      return kind === 'METER';
    case DiscountScopeTypeENUM.METER:
      return (
        kind === 'METER' &&
        Boolean(meta.meterSlug) &&
        Array.isArray(t.meterSlugs) &&
        t.meterSlugs.includes(meta.meterSlug!)
      );
    case DiscountScopeTypeENUM.ALL_FEES:
      return kind === 'BASE_FEE' || kind === 'FLAT_FEE';
    case DiscountScopeTypeENUM.FEE_SKU:
      return (
        (kind === 'BASE_FEE' || kind === 'FLAT_FEE') &&
        Boolean(meta.feeSku) &&
        Array.isArray(t.feeSkus) &&
        t.feeSkus.includes(meta.feeSku!)
      );
    case DiscountScopeTypeENUM.FEE_KIND:
      return (kind === 'BASE_FEE' || kind === 'FLAT_FEE') && Boolean(t.feeKind) && meta.feeKind === t.feeKind;
    case DiscountScopeTypeENUM.ALL_LLM:
      return kind === 'LLM';
    case DiscountScopeTypeENUM.LLM_MODEL:
      if (kind !== 'LLM' || !meta.llmSlug || !t.llmSlug) return false;
      if (meta.llmSlug !== t.llmSlug) return false;
      return !t.modelSlug || meta.modelSlug === t.modelSlug;
    case DiscountScopeTypeENUM.FEATURE_TAG:
      return (
        Boolean(meta.featureKey) &&
        Array.isArray(t.featureKeys) &&
        t.featureKeys.includes(meta.featureKey!)
      );
    default:
      return false;
  }
}

export function resolveBonusUnitsForMeter(
  meterSlug: string,
  featureKey: string | null | undefined,
  hasCustomRateCard: boolean,
  activeRules: DiscountRule[],
): { totalBonusMicro: bigint; appliedRules: DiscountRule[] } {
  let totalBonusMicro = 0n;
  const appliedRules: DiscountRule[] = [];
  const fakeMeta: RateableLineMeta = {
    line: {
      kind: 'METER',
      sku: `meter:${meterSlug}`,
      name: meterSlug,
      unit: 'unit',
      quantityMicro: '0',
      quantityDecimal: '0',
      unitPriceMicroCents: '0',
      totalCents: '0',
      totalUsd: '0.00',
      creditsMicro: '0',
    },
    meterSlug,
    featureKey,
    hasCustomRateCard,
  };

  for (const rule of activeRules) {
    if (rule.discountType !== DiscountTypeENUM.BONUS_UNITS) continue;
    if (!rule.bonusQuantityMicro || rule.bonusQuantityMicro <= 0n) continue;
    if (!matchesLineScope(rule, fakeMeta)) continue;
    totalBonusMicro += rule.bonusQuantityMicro;
    appliedRules.push(rule);
  }

  return { totalBonusMicro, appliedRules };
}

export function resolveFixedUnitPriceOverride(
  meterSlug: string,
  featureKey: string | null | undefined,
  hasCustomRateCard: boolean,
  activeRules: DiscountRule[],
): { rule: DiscountRule; unitPriceMicroCents: bigint } | null {
  const fakeMeta: RateableLineMeta = {
    line: {
      kind: 'METER',
      sku: `meter:${meterSlug}`,
      name: meterSlug,
      unit: 'unit',
      quantityMicro: '0',
      quantityDecimal: '0',
      unitPriceMicroCents: '0',
      totalCents: '0',
      totalUsd: '0.00',
      creditsMicro: '0',
    },
    meterSlug,
    featureKey,
    hasCustomRateCard,
  };

  const candidates = activeRules
    .filter(
      (r) =>
        r.discountType === DiscountTypeENUM.FIXED_UNIT_PRICE &&
        r.overrideUnitPriceMicroCents !== null &&
        r.overrideUnitPriceMicroCents >= 0n &&
        matchesLineScope(r, fakeMeta),
    )
    .sort((a, b) => a.applyOrder - b.applyOrder);

  const chosen = candidates[0];
  if (!chosen || chosen.overrideUnitPriceMicroCents === null) return null;
  return { rule: chosen, unitPriceMicroCents: chosen.overrideUnitPriceMicroCents };
}

function clampDiscount(
  rawDiscount: bigint,
  remainingBase: bigint,
  rule: DiscountRule,
  periodUsedById: Map<string, bigint>,
  lifetimeAppliedById: Map<string, bigint>,
): { applied: bigint; capReached: boolean } {
  if (rawDiscount <= 0n || remainingBase <= 0n) {
    return { applied: 0n, capReached: false };
  }
  let applied = rawDiscount > remainingBase ? remainingBase : rawDiscount;
  let capReached = false;

  if (rule.maxDiscountCentsPerPeriod !== null) {
    const used = periodUsedById.get(rule.id) ?? 0n;
    const room = rule.maxDiscountCentsPerPeriod > used ? rule.maxDiscountCentsPerPeriod - used : 0n;
    if (applied >= room) {
      applied = room;
      capReached = true;
    }
  }

  if (rule.maxTotalDiscountCents !== null) {
    const prior = lifetimeAppliedById.get(rule.id) ?? 0n;
    const usedNow = periodUsedById.get(rule.id) ?? 0n;
    const room =
      rule.maxTotalDiscountCents > prior + usedNow ? rule.maxTotalDiscountCents - (prior + usedNow) : 0n;
    if (applied >= room) {
      applied = room;
      capReached = true;
    }
  }

  return { applied, capReached };
}

function evaluateRuleGroup(
  baseCents: bigint,
  rules: DiscountRule[],
  periodUsedById: Map<string, bigint>,
  lifetimeAppliedById: Map<string, bigint>,
): { totalApplied: bigint; entries: Array<{ rule: DiscountRule; amountCents: bigint; capReached: boolean }> } {
  if (baseCents <= 0n || rules.length === 0) {
    return { totalApplied: 0n, entries: [] };
  }

  const ordered = [...rules].sort((a, b) => a.applyOrder - b.applyOrder || a.id.localeCompare(b.id));
  const stackable = ordered.filter((r) => r.stackingMode === DiscountStackingModeENUM.STACKABLE);
  const exclusiveOrBest = ordered.filter(
    (r) => r.stackingMode === DiscountStackingModeENUM.EXCLUSIVE || r.stackingMode === DiscountStackingModeENUM.BEST_ONLY,
  );

  // Compute stackable outcome without mutating outer maps yet.
  const computeStackable = () => {
    const tempPeriod = new Map(periodUsedById);
    let remaining = baseCents;
    let total = 0n;
    let additiveBpsUsed = 0;
    const entries: Array<{ rule: DiscountRule; amountCents: bigint; capReached: boolean }> = [];

    for (const rule of stackable) {
      if (remaining <= 0n) break;
      let raw = 0n;
      if (rule.discountType === DiscountTypeENUM.PERCENTAGE && rule.percentBps !== null) {
        if (rule.compoundMode === DiscountCompoundModeENUM.ADDITIVE) {
          const effectiveBps = Math.min(rule.percentBps, Math.max(0, 10_000 - additiveBpsUsed));
          raw = roundDiv(baseCents * BigInt(effectiveBps), 10_000n);
          additiveBpsUsed += effectiveBps;
        } else {
          raw = roundDiv(remaining * BigInt(rule.percentBps), 10_000n);
        }
      } else if (rule.discountType === DiscountTypeENUM.FIXED_AMOUNT && rule.amountCents !== null) {
        raw = rule.amountCents;
      }
      const { applied, capReached } = clampDiscount(raw, remaining, rule, tempPeriod, lifetimeAppliedById);
      if (applied > 0n) {
        remaining -= applied;
        total += applied;
        tempPeriod.set(rule.id, (tempPeriod.get(rule.id) ?? 0n) + applied);
        entries.push({ rule, amountCents: applied, capReached });
      }
    }
    return { totalApplied: total, entries };
  };

  // Explicit EXCLUSIVE rule takes precedence over BEST_ONLY & STACKABLE (first by applyOrder).
  const firstExclusive = exclusiveOrBest.find((r) => r.stackingMode === DiscountStackingModeENUM.EXCLUSIVE);
  const evalSingle = (rule: DiscountRule) => {
    let raw = 0n;
    if (rule.discountType === DiscountTypeENUM.PERCENTAGE && rule.percentBps !== null) {
      raw = roundDiv(baseCents * BigInt(rule.percentBps), 10_000n);
    } else if (rule.discountType === DiscountTypeENUM.FIXED_AMOUNT && rule.amountCents !== null) {
      raw = rule.amountCents;
    }
    const { applied, capReached } = clampDiscount(raw, baseCents, rule, periodUsedById, lifetimeAppliedById);
    return {
      totalApplied: applied,
      entries: applied > 0n ? [{ rule, amountCents: applied, capReached }] : [],
    };
  };

  if (firstExclusive) {
    return evalSingle(firstExclusive);
  }

  let best = computeStackable();
  for (const rule of exclusiveOrBest) {
    const candidate = evalSingle(rule);
    if (candidate.totalApplied > best.totalApplied) {
      best = candidate;
    }
  }
  return best;
}

@Injectable()
export class DiscountRatingService {
  /**
   * Applies Stage 2 (line-level) and Stage 3 (invoice-level ALL_CHARGES) discounts
   * deterministically using exact bigint cents math. Never produces negative line totals.
   */
  applyDiscountsToLines(input: {
    lines: RateableLineMeta[];
    activeRules: DiscountRule[];
    lifetimeAppliedById?: Map<string, bigint>;
  }): DiscountedSummaryResult {
    const lifetimeAppliedById = input.lifetimeAppliedById ?? new Map<string, bigint>();
    const periodUsedById = new Map<string, bigint>();
    const breakdownMap = new Map<string, AppliedDiscountSummaryDTO & { capReachedFlag: boolean }>();

    const recordBreakdown = (rule: DiscountRule, amountCents: bigint, capReached: boolean) => {
      if (amountCents <= 0n) return;
      periodUsedById.set(rule.id, (periodUsedById.get(rule.id) ?? 0n) + amountCents);
      const existing = breakdownMap.get(rule.id);
      if (existing) {
        const nextTotal = BigInt(existing.totalDiscountCents) + amountCents;
        existing.totalDiscountCents = nextTotal.toString();
        existing.totalDiscountUsd = centsToUsdString(nextTotal);
        if (capReached) existing.capReachedFlag = true;
      } else {
        breakdownMap.set(rule.id, {
          orgDiscountId: rule.id,
          code: rule.code,
          name: rule.name,
          discountType: rule.discountType,
          scopeType: rule.scopeType,
          totalDiscountCents: amountCents.toString(),
          totalDiscountUsd: centsToUsdString(amountCents),
          capReachedFlag: capReached,
        });
      }
    };

    const monetaryLineRules = input.activeRules.filter(
      (r) =>
        (r.discountType === DiscountTypeENUM.PERCENTAGE || r.discountType === DiscountTypeENUM.FIXED_AMOUNT) &&
        r.scopeType !== DiscountScopeTypeENUM.ALL_CHARGES &&
        r.scopeType !== DiscountScopeTypeENUM.CREDIT_OVERAGE,
    );

    const outLines: RatedLineItemDTO[] = [];
    let subtotalGrossCents = 0n;
    let totalAfterLineDiscounts = 0n;
    let totalDiscountCents = 0n;

    for (const meta of input.lines) {
      const preNetCents = BigInt(meta.line.totalCents);
      const grossCents = meta.preRatingGrossCents !== undefined ? meta.preRatingGrossCents : preNetCents;
      const preApplied = meta.preRatingDiscounts ?? [];
      let linePreDiscountSum = 0n;
      for (const pre of preApplied) {
        const amt = BigInt(pre.amountCents);
        linePreDiscountSum += amt;
        const matchedRule = input.activeRules.find((r) => r.id === pre.orgDiscountId);
        if (matchedRule) {
          recordBreakdown(matchedRule, amt, false);
        } else {
          const existing = breakdownMap.get(pre.orgDiscountId);
          if (existing) {
            const nextTotal = BigInt(existing.totalDiscountCents) + amt;
            existing.totalDiscountCents = nextTotal.toString();
            existing.totalDiscountUsd = centsToUsdString(nextTotal);
          } else {
            breakdownMap.set(pre.orgDiscountId, {
              orgDiscountId: pre.orgDiscountId,
              code: pre.code,
              name: pre.name,
              discountType: pre.discountType,
              scopeType: pre.scopeType,
              totalDiscountCents: amt.toString(),
              totalDiscountUsd: centsToUsdString(amt),
              capReachedFlag: false,
            });
          }
        }
      }

      const matching = monetaryLineRules.filter((r) => matchesLineScope(r, meta));
      const { totalApplied, entries } = evaluateRuleGroup(preNetCents, matching, periodUsedById, lifetimeAppliedById);

      const appliedDtos: AppliedDiscountLineDTO[] = [...preApplied];
      for (const entry of entries) {
        recordBreakdown(entry.rule, entry.amountCents, entry.capReached);
        appliedDtos.push({
          orgDiscountId: entry.rule.id,
          code: entry.rule.code,
          name: entry.rule.name,
          discountType: entry.rule.discountType,
          scopeType: entry.rule.scopeType,
          amountCents: entry.amountCents.toString(),
          amountUsd: centsToUsdString(entry.amountCents),
        });
      }

      const lineDiscountTotal = linePreDiscountSum + totalApplied;
      const lineNetCents = preNetCents > totalApplied ? preNetCents - totalApplied : 0n;

      subtotalGrossCents += grossCents;
      totalAfterLineDiscounts += lineNetCents;
      totalDiscountCents += lineDiscountTotal;

      outLines.push({
        ...meta.line,
        grossCents: grossCents.toString(),
        grossUsd: centsToUsdString(grossCents),
        discountCents: lineDiscountTotal.toString(),
        discountUsd: centsToUsdString(lineDiscountTotal),
        totalCents: lineNetCents.toString(),
        totalUsd: centsToUsdString(lineNetCents),
        ...(appliedDtos.length > 0 ? { appliedDiscounts: appliedDtos } : {}),
      });
    }

    // Stage 3: Invoice-wide (ALL_CHARGES) discounts on post-line-discount subtotal.
    const invoiceRules = input.activeRules.filter(
      (r) =>
        r.scopeType === DiscountScopeTypeENUM.ALL_CHARGES &&
        (r.discountType === DiscountTypeENUM.PERCENTAGE || r.discountType === DiscountTypeENUM.FIXED_AMOUNT) &&
        (r.minSubtotalCents === null || totalAfterLineDiscounts >= r.minSubtotalCents),
    );

    const invoiceResult = evaluateRuleGroup(
      totalAfterLineDiscounts,
      invoiceRules,
      periodUsedById,
      lifetimeAppliedById,
    );
    for (const entry of invoiceResult.entries) {
      recordBreakdown(entry.rule, entry.amountCents, entry.capReached);
    }

    const totalCents =
      totalAfterLineDiscounts > invoiceResult.totalApplied
        ? totalAfterLineDiscounts - invoiceResult.totalApplied
        : 0n;
    totalDiscountCents += invoiceResult.totalApplied;

    const discountBreakdown: AppliedDiscountSummaryDTO[] = [...breakdownMap.values()].map(
      ({ capReachedFlag, ...rest }) => ({
        ...rest,
        ...(capReachedFlag ? { capReached: true } : {}),
      }),
    );

    return {
      lines: outLines,
      subtotalGrossCents,
      totalDiscountCents,
      totalCents,
      discountBreakdown,
    };
  }

  /**
   * Computes reduced creditsMicro when opt-in REDUCE_CREDITS PERCENTAGE discounts apply.
   */
  applyCreditDiscountMicro(
    creditsMicro: bigint,
    activeRules: DiscountRule[],
    target: { scope: 'METER'; meterSlug: string; featureKey?: string | null } | { scope: 'CREDIT_OVERAGE' },
  ): bigint {
    if (creditsMicro <= 0n) return 0n;
    const matching = activeRules.filter((r) => {
      if (r.creditImpact !== DiscountCreditImpactENUM.REDUCE_CREDITS && target.scope !== 'CREDIT_OVERAGE') {
        return false;
      }
      if (r.discountType !== DiscountTypeENUM.PERCENTAGE || r.percentBps === null) return false;
      if (target.scope === 'CREDIT_OVERAGE') {
        return r.scopeType === DiscountScopeTypeENUM.CREDIT_OVERAGE;
      }
      return matchesLineScope(r, {
        line: {
          kind: 'METER',
          sku: `meter:${target.meterSlug}`,
          name: target.meterSlug,
          unit: 'unit',
          quantityMicro: '0',
          quantityDecimal: '0',
          unitPriceMicroCents: '0',
          totalCents: '0',
          totalUsd: '0.00',
          creditsMicro: creditsMicro.toString(),
        },
        meterSlug: target.meterSlug,
        featureKey: target.featureKey,
      });
    });

    let remaining = creditsMicro;
    for (const rule of matching.sort((a, b) => a.applyOrder - b.applyOrder)) {
      if (rule.percentBps === null) continue;
      const reduction = roundDiv(remaining * BigInt(rule.percentBps), 10_000n);
      remaining = remaining > reduction ? remaining - reduction : 0n;
      if (rule.stackingMode === DiscountStackingModeENUM.EXCLUSIVE) break;
    }
    return remaining;
  }

  /** Formats a bonus quantity rule line annotation. */
  formatBonusAppliedLine(rule: DiscountRule, bonusMicro: bigint, savingsCents: bigint): AppliedDiscountLineDTO {
    return {
      orgDiscountId: rule.id,
      code: rule.code,
      name: rule.name,
      discountType: rule.discountType,
      scopeType: rule.scopeType,
      amountCents: savingsCents.toString(),
      amountUsd: centsToUsdString(savingsCents),
      bonusQuantityDecimal: formatMicroToDecimal(bonusMicro),
    };
  }
}
