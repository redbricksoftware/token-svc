import { Injectable, Optional } from '@nestjs/common';
import {
  ChargeCadenceENUM,
  ChargeKindENUM,
  CreditBillingPeriodENUM,
  MeterRateCardStatusENUM,
  PricingModelENUM,
  type AppliedDiscountLineDTO,
  type PlanFeeDefaultDTO,
  type PricingTierDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { roundDiv } from '../../credit/shared/credit.helpers.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import {
  DiscountRatingService,
  resolveBonusUnitsForMeter,
  resolveFixedUnitPriceOverride,
  type DiscountRule,
  type RateableLineMeta,
} from '../../discounts/services/discount-rating.service.js';
import { DiscountsService, orgDiscountToRule } from '../../discounts/services/discounts.service.js';
import {
  formatMicroToDecimal,
  MICRO_UNITS_PER_UNIT,
  parseDecimalToMicro,
  rateQuantityMicro,
  type RateableCard,
} from '../../meters/services/meter-rating.service.js';
import { MetersService } from '../../meters/services/meters.service.js';
import { OrgFeeSchedulesService } from '../../meters/services/org-fee-schedules.service.js';
import { OrganizationsService } from '../../organizations/services/organizations.service.js';
import { PlansService } from '../../plans/services/plans.service.js';
import { centsToUsdString, microCentsToCentsCeil } from '../../shared/money.helpers.js';
import type {
  ConfigDraftBoundaryPointDTO,
  ConfigDraftBoundaryScenarioDTO,
  ConfigDraftSimulationInput,
  ConfigDraftSimulationLineDTO,
  ConfigDraftSimulationResultDTO,
} from '../dto/config-drafts.dto.js';
import type { ConfigDraft } from '../entities/config-draft.entity.js';

interface SimMeterSpec {
  slug: string;
  displayName: string;
  unit: string;
  featureKey: string | null;
  card: RateableCard | null;
  hasCustomRateCard: boolean;
  source: 'DRAFT' | 'LIVE';
  defaultQty: string;
}

function projectToMonthlyCents(amountCents: bigint, cadence: ChargeCadenceENUM): {
  monthlyCents: bigint;
  isOneTime: boolean;
} {
  switch (cadence) {
    case ChargeCadenceENUM.MONTHLY:
      return { monthlyCents: amountCents, isOneTime: false };
    case ChargeCadenceENUM.QUARTERLY:
      return { monthlyCents: roundDiv(amountCents, 3n), isOneTime: false };
    case ChargeCadenceENUM.ANNUALLY:
      return { monthlyCents: roundDiv(amountCents, 12n), isOneTime: false };
    case ChargeCadenceENUM.ONE_TIME:
    default:
      return { monthlyCents: 0n, isOneTime: true };
  }
}

function projectCreditsToMonthly(credits: bigint, period: CreditBillingPeriodENUM): bigint {
  switch (period) {
    case CreditBillingPeriodENUM.QUARTERLY:
      return roundDiv(credits, 3n);
    case CreditBillingPeriodENUM.ANNUALLY:
      return roundDiv(credits, 12n);
    case CreditBillingPeriodENUM.MONTHLY:
    default:
      return credits;
  }
}

function draftCardToRateable(rc: {
  pricingModel: PricingModelENUM;
  unitPriceMicroCents?: string;
  packageSizeMicro?: string | null;
  includedQuantity?: string;
  minimumChargeCents?: string | null;
  maximumChargeCents?: string | null;
  tiers?: PricingTierDTO[] | null;
}): RateableCard {
  return {
    pricingModel: rc.pricingModel,
    unitPriceMicroCents: rc.unitPriceMicroCents ? BigInt(rc.unitPriceMicroCents) : 0n,
    packageSizeMicro: rc.packageSizeMicro ? BigInt(rc.packageSizeMicro) : null,
    includedQuantityMicro: rc.includedQuantity ? parseDecimalToMicro(rc.includedQuantity, 'includedQuantity') : 0n,
    minimumChargeCents: rc.minimumChargeCents != null ? BigInt(rc.minimumChargeCents) : null,
    maximumChargeCents: rc.maximumChargeCents != null ? BigInt(rc.maximumChargeCents) : null,
    tiers: rc.tiers ?? null,
  };
}

function safeParseQtyMicro(raw: string | undefined): bigint {
  if (!raw || raw.trim() === '') return 0n;
  try {
    return parseDecimalToMicro(raw.trim(), 'quantity');
  } catch {
    return 0n;
  }
}

function safeParseBigInt(raw: string | undefined | null): bigint {
  if (!raw || raw.trim() === '') return 0n;
  return /^\d+$/.test(raw.trim()) ? BigInt(raw.trim()) : 0n;
}

@Injectable()
export class ConfigDraftSimulatorService {
  constructor(
    private readonly meters: MetersService,
    private readonly plans: PlansService,
    private readonly creditPricing: CreditPricingService,
    private readonly discountRating: DiscountRatingService,
    @Optional() private readonly discounts?: DiscountsService,
    @Optional() private readonly orgs?: OrganizationsService,
    @Optional() private readonly feeSchedules?: OrgFeeSchedulesService,
  ) {}

  async simulate(
    draft: Pick<ConfigDraft, 'id' | 'orgId' | 'payload'>,
    input: ConfigDraftSimulationInput = {},
  ): Promise<ConfigDraftSimulationResultDTO> {
    const warnings: string[] = [];
    const payload = draft.payload ?? {};
    const orgDeal = payload.orgDeal ?? null;
    const effectiveOrgId = orgDeal?.orgId ?? draft.orgId ?? null;
    const defaults = payload.defaultSimulation ?? {};

    const period = input.period ?? defaults.period ?? 'MONTHLY';
    const meterQuantities: Record<string, string> = {
      ...(defaults.meterQuantities ?? {}),
      ...(input.meterQuantities ?? {}),
    };

    // 1. Credit peg & currency
    let currency = orgDeal?.currency ?? 'USD';
    if (effectiveOrgId && this.orgs) {
      try {
        const org = await this.orgs.get(effectiveOrgId);
        currency = org.currency || currency;
      } catch {
        warnings.push(`Target organization ${effectiveOrgId} not found; simulating as new org.`);
      }
    }

    let peg: bigint | null = payload.creditPegMicroCents ? safeParseBigInt(payload.creditPegMicroCents) : null;
    if (peg === null || peg <= 0n) {
      peg = await this.creditPricing.currentOrNull();
    }

    // 2. Plan resolution (draft plan or live referenced plan)
    let referencedPlanFeeDefaults: PlanFeeDefaultDTO[] = [];
    let referencedPlanSlug: string | undefined = payload.plan?.slug;
    let planAllotmentCredits = payload.plan?.creditPolicyDefaults?.allotmentCredits ?? null;
    let planCreditPeriod =
      payload.plan?.creditPolicyDefaults?.billingPeriod ?? CreditBillingPeriodENUM.MONTHLY;

    if (payload.plan?.feeDefaults?.length) {
      referencedPlanFeeDefaults = [...payload.plan.feeDefaults];
    }

    if (orgDeal?.planId || orgDeal?.planSlug) {
      try {
        const livePlan = orgDeal.planId
          ? await this.plans.getPlanById(orgDeal.planId)
          : await this.plans.getPlanBySlug(orgDeal.planSlug!);
        referencedPlanSlug = livePlan.slug;
        if (!referencedPlanFeeDefaults.length && livePlan.feeDefaults?.length) {
          referencedPlanFeeDefaults = [...livePlan.feeDefaults];
        }
        if (!planAllotmentCredits && livePlan.creditPolicyDefaults?.allotmentCredits) {
          planAllotmentCredits = livePlan.creditPolicyDefaults.allotmentCredits;
          planCreditPeriod =
            livePlan.creditPolicyDefaults.billingPeriod ?? CreditBillingPeriodENUM.MONTHLY;
        }
      } catch {
        warnings.push(
          `Referenced plan ${orgDeal.planId ?? orgDeal.planSlug} not found in live catalog.`,
        );
      }
    }

    if (orgDeal?.creditPolicyOverrides?.allotmentCredits) {
      planAllotmentCredits = orgDeal.creditPolicyOverrides.allotmentCredits;
      planCreditPeriod =
        orgDeal.creditPolicyOverrides.billingPeriod ?? planCreditPeriod;
    }

    const aiCreditsRaw =
      input.aiCredits ??
      defaults.aiCredits ??
      (planAllotmentCredits ? projectCreditsToMonthly(safeParseBigInt(planAllotmentCredits), planCreditPeriod).toString() : '0');
    const aiOverageCreditsRaw = input.aiOverageCredits ?? defaults.aiOverageCredits ?? '0';

    // 3. Build unified meters map (live + draft overlay)
    const meterMap = new Map<string, SimMeterSpec>();
    const liveMeters = await this.meters.listMeters();
    const now = new Date();
    for (const m of liveMeters) {
      if (!m.isActive) continue;
      const liveCard = effectiveOrgId
        ? await this.meters.resolveActiveRateCard(m.id, effectiveOrgId, now)
        : ((await this.meters.listRateCards(m.id)).find(
            (c) => c.orgId === null && c.status === MeterRateCardStatusENUM.PUBLISHED,
          ) ?? null);
      meterMap.set(m.slug, {
        slug: m.slug,
        displayName: m.displayName,
        unit: m.unit,
        featureKey: m.featureKey ?? null,
        card: liveCard,
        hasCustomRateCard: Boolean(liveCard && effectiveOrgId && liveCard.orgId === effectiveOrgId),
        source: 'LIVE',
        defaultQty: meterQuantities[m.slug] ?? '0',
      });
    }

    for (const dm of payload.meters ?? []) {
      const existing = meterMap.get(dm.slug);
      const card = dm.rateCard ? draftCardToRateable(dm.rateCard) : (existing?.card ?? null);
      meterMap.set(dm.slug, {
        slug: dm.slug,
        displayName: dm.displayName,
        unit: dm.unit,
        featureKey: dm.featureKey ?? existing?.featureKey ?? null,
        card,
        hasCustomRateCard: Boolean(effectiveOrgId && dm.rateCard),
        source: 'DRAFT',
        defaultQty: meterQuantities[dm.slug] ?? '0',
      });
      if (!card) {
        warnings.push(`Meter '${dm.slug}' has no rate card; simulated cost will be $0.00.`);
      }
    }

    // 4. Resolve active discount rules (optional preserved live discounts + draft candidate discounts)
    const activeRules: DiscountRule[] = [];
    if (effectiveOrgId && orgDeal?.preserveExistingDiscounts !== false && this.discounts) {
      try {
        const liveDiscounts = await this.discounts.getActiveDiscountsForBillingOrg(effectiveOrgId);
        for (const ld of liveDiscounts) {
          activeRules.push(orgDiscountToRule(ld));
        }
      } catch {
        warnings.push(`Could not load existing discounts for org ${effectiveOrgId}.`);
      }
    }

    if (orgDeal?.discounts?.length && this.discounts) {
      for (let i = 0; i < orgDeal.discounts.length; i += 1) {
        try {
          activeRules.push(
            await this.discounts.resolveCandidateInputToRule(orgDeal.discounts[i]!, i, referencedPlanSlug),
          );
        } catch (err) {
          warnings.push(
            `Discount #${i + 1} skipped in simulation: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    // 5. Build recurring line metas & one-time line metas
    const recurringMetas: RateableLineMeta[] = [];
    const recurringMetaInfo: Array<{
      cadence: string;
      featureKey: string | null;
      source: 'DRAFT' | 'LIVE' | 'PLAN_DEFAULT';
    }> = [];
    const oneTimeMetas: RateableLineMeta[] = [];
    const oneTimeMetaInfo: Array<{
      cadence: string;
      featureKey: string | null;
      source: 'DRAFT' | 'LIVE' | 'PLAN_DEFAULT';
    }> = [];

    // 5a. AI Credits (base monthly + overage)
    const aiCredits = safeParseBigInt(aiCreditsRaw);
    const aiOverageCredits = safeParseBigInt(aiOverageCreditsRaw);
    if (aiCredits > 0n && peg && peg > 0n) {
      const baseCents = microCentsToCentsCeil(aiCredits * peg);
      recurringMetas.push({
        line: {
          kind: 'LLM',
          sku: 'llm:credits_base',
          name: 'AI Credits (Included / Base)',
          unit: 'credit',
          quantityMicro: (aiCredits * MICRO_UNITS_PER_UNIT).toString(),
          quantityDecimal: aiCredits.toString(),
          unitPriceMicroCents: peg.toString(),
          totalCents: baseCents.toString(),
          totalUsd: centsToUsdString(baseCents),
          creditsMicro: (aiCredits * MICRO_UNITS_PER_UNIT).toString(),
        },
      });
      recurringMetaInfo.push({ cadence: 'MONTHLY', featureKey: null, source: payload.creditPegMicroCents ? 'DRAFT' : 'LIVE' });
    }
    if (aiOverageCredits > 0n && peg && peg > 0n) {
      const overageRate =
        orgDeal?.creditPolicyOverrides?.negotiatedOverageRateMicroCents ??
        payload.plan?.creditPolicyDefaults?.negotiatedOverageRateMicroCents;
      const effectivePeg = overageRate ? safeParseBigInt(overageRate) : peg;
      const overageCents = microCentsToCentsCeil(aiOverageCredits * effectivePeg);
      recurringMetas.push({
        line: {
          kind: 'LLM',
          sku: 'llm:credits_overage',
          name: 'AI Credits (Overage)',
          unit: 'credit',
          quantityMicro: (aiOverageCredits * MICRO_UNITS_PER_UNIT).toString(),
          quantityDecimal: aiOverageCredits.toString(),
          unitPriceMicroCents: effectivePeg.toString(),
          totalCents: overageCents.toString(),
          totalUsd: centsToUsdString(overageCents),
          creditsMicro: (aiOverageCredits * MICRO_UNITS_PER_UNIT).toString(),
        },
      });
      recurringMetaInfo.push({ cadence: 'MONTHLY', featureKey: null, source: overageRate ? 'DRAFT' : 'LIVE' });
    }

    // 5b. Meters (include draft meters even at 0 qty so users see & tweak them; live meters only when qty > 0 or has min charge)
    for (const meter of meterMap.values()) {
      const qtyRaw = meterQuantities[meter.slug];
      const qtyMicro = safeParseQtyMicro(qtyRaw);
      const hasMin =
        meter.card?.minimumChargeCents !== null &&
        meter.card?.minimumChargeCents !== undefined &&
        meter.card.minimumChargeCents > 0n;
      if (meter.source === 'LIVE' && qtyMicro === 0n && !hasMin && qtyRaw === undefined) {
        continue;
      }

      const { grossRated, effectiveRated, preRatingDiscounts } = this.rateMeterWithPreDiscounts(
        meter,
        qtyMicro,
        peg,
        activeRules,
      );

      recurringMetas.push({
        line: {
          kind: 'METER',
          sku: `meter:${meter.slug}`,
          name: meter.displayName,
          unit: meter.unit,
          quantityMicro: qtyMicro.toString(),
          quantityDecimal: formatMicroToDecimal(qtyMicro),
          unitPriceMicroCents: effectiveRated.effectiveUnitPriceMicroCents.toString(),
          totalCents: effectiveRated.totalCents.toString(),
          totalUsd: centsToUsdString(effectiveRated.totalCents),
          creditsMicro: effectiveRated.creditsMicro.toString(),
        },
        meterSlug: meter.slug,
        featureKey: meter.featureKey,
        hasCustomRateCard: meter.hasCustomRateCard,
        preRatingGrossCents: grossRated.totalCents,
        preRatingDiscounts,
      });
      recurringMetaInfo.push({ cadence: 'MONTHLY', featureKey: meter.featureKey, source: meter.source });
    }

    // 5c. Fee schedules (plan defaults + draft custom fees + existing org fees when modifying)
    const addFee = (
      fee: {
        kind: ChargeKindENUM;
        cadence: ChargeCadenceENUM;
        sku: string;
        name: string;
        amountCents: string;
        featureKey?: string | null;
      },
      source: 'DRAFT' | 'LIVE' | 'PLAN_DEFAULT',
    ) => {
      const amountCents = safeParseBigInt(fee.amountCents);
      const { monthlyCents, isOneTime } = projectToMonthlyCents(amountCents, fee.cadence);
      const targetCents = isOneTime ? amountCents : monthlyCents;
      const meta: RateableLineMeta = {
        line: {
          kind: fee.kind,
          sku: fee.sku,
          name: fee.name,
          unit: isOneTime ? 'one-time' : fee.cadence.toLowerCase(),
          quantityMicro: MICRO_UNITS_PER_UNIT.toString(),
          quantityDecimal: '1',
          unitPriceMicroCents: (targetCents * 1_000_000n).toString(),
          totalCents: targetCents.toString(),
          totalUsd: centsToUsdString(targetCents),
          creditsMicro: '0',
        },
        feeSku: fee.sku,
        feeKind: fee.kind,
        featureKey: fee.featureKey ?? null,
      };
      const info = { cadence: fee.cadence, featureKey: fee.featureKey ?? null, source };
      if (isOneTime) {
        oneTimeMetas.push(meta);
        oneTimeMetaInfo.push(info);
      } else {
        recurringMetas.push(meta);
        recurringMetaInfo.push(info);
      }
    };

    const seenSkus = new Set<string>();
    for (const f of orgDeal?.customFeeSchedules ?? []) {
      seenSkus.add(f.sku);
      addFee(f, 'DRAFT');
    }
    for (const f of referencedPlanFeeDefaults) {
      if (seenSkus.has(f.sku)) continue;
      seenSkus.add(f.sku);
      addFee(f, payload.plan ? 'DRAFT' : 'PLAN_DEFAULT');
    }
    if (effectiveOrgId && this.feeSchedules && orgDeal?.applyDefaults === false) {
      try {
        const liveFees = await this.feeSchedules.listForOrg(effectiveOrgId);
        for (const lf of liveFees) {
          if (!lf.isActive || seenSkus.has(lf.sku)) continue;
          seenSkus.add(lf.sku);
          addFee(
            {
              kind: lf.kind,
              cadence: lf.cadence,
              sku: lf.sku,
              name: lf.name,
              amountCents: lf.amountCents.toString(),
              featureKey: lf.featureKey ?? null,
            },
            'LIVE',
          );
        }
      } catch {
        // Non-fatal in simulation.
      }
    }

    // 6. Run authoritative DiscountRatingService on recurring & one-time sets
    const recurringResult = this.discountRating.applyDiscountsToLines({
      lines: recurringMetas,
      activeRules,
    });
    const oneTimeResult = oneTimeMetas.length
      ? this.discountRating.applyDiscountsToLines({
          lines: oneTimeMetas,
          activeRules: activeRules.filter((r) => r.scopeType !== 'ALL_CHARGES'),
        })
      : {
          lines: [],
          subtotalGrossCents: 0n,
          totalDiscountCents: 0n,
          totalCents: 0n,
          discountBreakdown: [],
        };

    const lines: ConfigDraftSimulationLineDTO[] = [];
    recurringResult.lines.forEach((line, idx) => {
      const info = recurringMetaInfo[idx]!;
      const gross = BigInt(line.grossCents ?? line.totalCents);
      const disc = BigInt(line.discountCents ?? '0');
      const net = BigInt(line.totalCents);
      lines.push({
        kind: line.kind,
        sku: line.sku,
        name: line.name,
        cadence: info.cadence,
        unit: line.unit,
        quantityDecimal: line.quantityDecimal,
        featureKey: info.featureKey,
        effectiveUnitPriceMicroCents: line.unitPriceMicroCents,
        monthlyGrossCents: gross.toString(),
        monthlyGrossUsd: centsToUsdString(gross),
        monthlyDiscountCents: disc.toString(),
        monthlyDiscountUsd: centsToUsdString(disc),
        monthlyNetCents: net.toString(),
        monthlyNetUsd: centsToUsdString(net),
        annualNetCents: (net * 12n).toString(),
        annualNetUsd: centsToUsdString(net * 12n),
        isOneTime: false,
        appliedDiscounts: line.appliedDiscounts ?? [],
        source: info.source,
      });
    });

    oneTimeResult.lines.forEach((line, idx) => {
      const info = oneTimeMetaInfo[idx]!;
      const gross = BigInt(line.grossCents ?? line.totalCents);
      const disc = BigInt(line.discountCents ?? '0');
      const net = BigInt(line.totalCents);
      lines.push({
        kind: line.kind,
        sku: line.sku,
        name: line.name,
        cadence: info.cadence,
        unit: line.unit,
        quantityDecimal: line.quantityDecimal,
        featureKey: info.featureKey,
        effectiveUnitPriceMicroCents: line.unitPriceMicroCents,
        monthlyGrossCents: gross.toString(),
        monthlyGrossUsd: centsToUsdString(gross),
        monthlyDiscountCents: disc.toString(),
        monthlyDiscountUsd: centsToUsdString(disc),
        monthlyNetCents: net.toString(),
        monthlyNetUsd: centsToUsdString(net),
        annualNetCents: net.toString(),
        annualNetUsd: centsToUsdString(net),
        isOneTime: true,
        appliedDiscounts: line.appliedDiscounts ?? [],
        source: info.source,
      });
    });

    // 7. Build boundary verification matrix for meters in draft (or simulated live meters)
    const boundaryScenarios: ConfigDraftBoundaryScenarioDTO[] = [];
    for (const meter of meterMap.values()) {
      if (!meter.card) continue;
      if (meter.source === 'LIVE' && meterQuantities[meter.slug] === undefined) continue;
      boundaryScenarios.push(this.buildBoundaryScenario(meter, peg, activeRules));
    }

    const mGross = recurringResult.subtotalGrossCents;
    const mDisc = recurringResult.totalDiscountCents;
    const mNet = recurringResult.totalCents;

    return {
      draftId: draft.id,
      currency,
      creditPegMicroCents: peg ? peg.toString() : null,
      period,
      meterQuantities,
      aiCredits: aiCredits.toString(),
      aiOverageCredits: aiOverageCredits.toString(),
      totals: {
        monthlyGrossCents: mGross.toString(),
        monthlyGrossUsd: centsToUsdString(mGross),
        monthlyDiscountCents: mDisc.toString(),
        monthlyDiscountUsd: centsToUsdString(mDisc),
        monthlyNetCents: mNet.toString(),
        monthlyNetUsd: centsToUsdString(mNet),
        quarterlyGrossCents: (mGross * 3n).toString(),
        quarterlyGrossUsd: centsToUsdString(mGross * 3n),
        quarterlyDiscountCents: (mDisc * 3n).toString(),
        quarterlyDiscountUsd: centsToUsdString(mDisc * 3n),
        quarterlyNetCents: (mNet * 3n).toString(),
        quarterlyNetUsd: centsToUsdString(mNet * 3n),
        annualGrossCents: (mGross * 12n).toString(),
        annualGrossUsd: centsToUsdString(mGross * 12n),
        annualDiscountCents: (mDisc * 12n).toString(),
        annualDiscountUsd: centsToUsdString(mDisc * 12n),
        annualNetCents: (mNet * 12n).toString(),
        annualNetUsd: centsToUsdString(mNet * 12n),
        oneTimeGrossCents: oneTimeResult.subtotalGrossCents.toString(),
        oneTimeGrossUsd: centsToUsdString(oneTimeResult.subtotalGrossCents),
        oneTimeDiscountCents: oneTimeResult.totalDiscountCents.toString(),
        oneTimeDiscountUsd: centsToUsdString(oneTimeResult.totalDiscountCents),
        oneTimeNetCents: oneTimeResult.totalCents.toString(),
        oneTimeNetUsd: centsToUsdString(oneTimeResult.totalCents),
      },
      lines,
      discountBreakdown: [...recurringResult.discountBreakdown, ...oneTimeResult.discountBreakdown],
      boundaryScenarios,
      warnings,
    };
  }

  private rateMeterWithPreDiscounts(
    meter: SimMeterSpec,
    qtyMicro: bigint,
    peg: bigint | null,
    activeRules: DiscountRule[],
  ) {
    const card = meter.card;
    const zeroRated = {
      includedQuantityMicro: 0n,
      billableQuantityMicro: qtyMicro,
      totalMicroCents: 0n,
      totalCents: 0n,
      effectiveUnitPriceMicroCents: 0n,
      creditsMicro: 0n,
    };
    const grossRated = card ? rateQuantityMicro(qtyMicro, card, peg) : zeroRated;
    let effectiveRated = grossRated;
    const preRatingDiscounts: AppliedDiscountLineDTO[] = [];

    if (card && activeRules.length > 0) {
      const bonusRes = resolveBonusUnitsForMeter(meter.slug, meter.featureKey, meter.hasCustomRateCard, activeRules);
      const fixedOverride = resolveFixedUnitPriceOverride(
        meter.slug,
        meter.featureKey,
        meter.hasCustomRateCard,
        activeRules,
      );
      if (bonusRes.totalBonusMicro > 0n || fixedOverride) {
        const adjustedCard: RateableCard = {
          pricingModel: card.pricingModel,
          unitPriceMicroCents: fixedOverride ? fixedOverride.unitPriceMicroCents : card.unitPriceMicroCents,
          packageSizeMicro: card.packageSizeMicro,
          includedQuantityMicro: (card.includedQuantityMicro ?? 0n) + bonusRes.totalBonusMicro,
          minimumChargeCents: card.minimumChargeCents,
          maximumChargeCents: card.maximumChargeCents,
          tiers: card.tiers,
        };
        effectiveRated = rateQuantityMicro(qtyMicro, adjustedCard, peg);
        const preSavings =
          grossRated.totalCents > effectiveRated.totalCents ? grossRated.totalCents - effectiveRated.totalCents : 0n;
        if (preSavings > 0n) {
          if (bonusRes.appliedRules.length > 0) {
            preRatingDiscounts.push(
              this.discountRating.formatBonusAppliedLine(
                bonusRes.appliedRules[0]!,
                bonusRes.totalBonusMicro,
                preSavings,
              ),
            );
          } else if (fixedOverride) {
            preRatingDiscounts.push({
              orgDiscountId: fixedOverride.rule.id,
              code: fixedOverride.rule.code,
              name: fixedOverride.rule.name,
              discountType: fixedOverride.rule.discountType,
              scopeType: fixedOverride.rule.scopeType,
              amountCents: preSavings.toString(),
              amountUsd: centsToUsdString(preSavings),
            });
          }
        }
      }
    }

    return { grossRated, effectiveRated, preRatingDiscounts };
  }

  private buildBoundaryScenario(
    meter: SimMeterSpec,
    peg: bigint | null,
    activeRules: DiscountRule[],
  ): ConfigDraftBoundaryScenarioDTO {
    const card = meter.card!;
    const probes: Array<{ label: string; qtyMicro: bigint }> = [{ label: 'Zero', qtyMicro: 0n }];
    const included = card.includedQuantityMicro ?? 0n;
    if (included > 0n) {
      probes.push({ label: 'Included limit', qtyMicro: included });
      probes.push({ label: 'Included + 1', qtyMicro: included + MICRO_UNITS_PER_UNIT });
    }
    if (card.tiers?.length) {
      for (let i = 0; i < card.tiers.length; i += 1) {
        const capRaw = card.tiers[i]?.upToUnitsMicro;
        if (!capRaw) continue;
        const cap = BigInt(capRaw);
        probes.push({ label: `Tier ${i + 1} edge`, qtyMicro: included + cap });
        probes.push({ label: `Tier ${i + 1} + 1`, qtyMicro: included + cap + MICRO_UNITS_PER_UNIT });
      }
    }
    if (probes.length === 1) {
      probes.push({ label: '1 unit', qtyMicro: MICRO_UNITS_PER_UNIT });
      probes.push({ label: '10 units', qtyMicro: 10n * MICRO_UNITS_PER_UNIT });
      probes.push({ label: '100 units', qtyMicro: 100n * MICRO_UNITS_PER_UNIT });
    }

    const seen = new Set<string>();
    const points: ConfigDraftBoundaryPointDTO[] = [];
    for (const probe of probes) {
      const key = probe.qtyMicro.toString();
      if (seen.has(key)) continue;
      seen.add(key);

      const { grossRated, effectiveRated, preRatingDiscounts } = this.rateMeterWithPreDiscounts(
        meter,
        probe.qtyMicro,
        peg,
        activeRules,
      );
      const res = this.discountRating.applyDiscountsToLines({
        lines: [
          {
            line: {
              kind: 'METER',
              sku: `meter:${meter.slug}`,
              name: meter.displayName,
              unit: meter.unit,
              quantityMicro: key,
              quantityDecimal: formatMicroToDecimal(probe.qtyMicro),
              unitPriceMicroCents: effectiveRated.effectiveUnitPriceMicroCents.toString(),
              totalCents: effectiveRated.totalCents.toString(),
              totalUsd: centsToUsdString(effectiveRated.totalCents),
              creditsMicro: effectiveRated.creditsMicro.toString(),
            },
            meterSlug: meter.slug,
            featureKey: meter.featureKey,
            hasCustomRateCard: meter.hasCustomRateCard,
            preRatingGrossCents: grossRated.totalCents,
            preRatingDiscounts,
          },
        ],
        activeRules,
      });

      points.push({
        label: probe.label,
        quantityDecimal: formatMicroToDecimal(probe.qtyMicro),
        grossCents: res.subtotalGrossCents.toString(),
        grossUsd: centsToUsdString(res.subtotalGrossCents),
        discountCents: res.totalDiscountCents.toString(),
        discountUsd: centsToUsdString(res.totalDiscountCents),
        netCents: res.totalCents.toString(),
        netUsd: centsToUsdString(res.totalCents),
      });
    }

    return {
      meterSlug: meter.slug,
      meterName: meter.displayName,
      unit: meter.unit,
      pricingModel: card.pricingModel,
      points: points.slice(0, 8),
    };
  }
}
