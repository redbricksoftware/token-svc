import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, IsNull, Not, Repository } from 'typeorm';
import { BillingModeENUM, CreditBillingPeriodENUM, CreditOutagePolicyENUM } from '@redbricksoftware/token-svc-sdk/types';
import { OrgCreditPolicy, type StoredBillingTerms } from '../../organizations/entities/org-credit-policy.entity.js';
import { CreditMeteringChange } from '../../credit/entities/credit-metering-change.entity.js';
import { CreditMeteringENUM } from '../../credit/shared/credit-metering.enum.js';
import { lockOrgCredits, startMetering, type PeriodBalance } from '../../credit/shared/period-ledger.js';
import { planTermsChange, termsInForce, type BillingTerms, type PriorTerms } from '../shared/terms-change.js';
import { translateCreditDbError } from '../shared/creditDbError.helper.js';

export interface ResolvedCreditPolicy {
  orgId: string;
  billingMode: BillingModeENUM;
  billingPeriod: CreditBillingPeriodENUM;
  allotmentCredits: bigint;
  overageCapCredits: bigint | null;
  rolloverPercent: number;
  thresholdPercents: number[];
  negotiatedOverageRateMicroCents: bigint | null;
  // FLUX-UX-1 C1 velocity caps. null = no cap for that window; cutoffs block,
  // warnings are advisory only.
  dailyCutoffCredits: bigint | null;
  weeklyCutoffCredits: bigint | null;
  dailyWarningCredits: bigint | null;
  weeklyWarningCredits: bigint | null;
  outagePolicy?: CreditOutagePolicyENUM;
  degradedCapCreditsMicro?: bigint | null;
  isDefault: boolean;
  metering?: CreditMeteringENUM;
  /** While a billing period switch waits: the terms that still hold. Read terms through {@link termsInForce}. */
  prior: PriorTerms | null;
}

export interface LatestMeteringChange {
  metered: boolean;
  reason: string;
  changedBy: string;
  changedAt: Date;
}

export interface UpsertCreditPolicyInput {
  billingMode?: BillingModeENUM;
  billingPeriod?: CreditBillingPeriodENUM;
  allotmentCredits?: bigint;
  overageCapCredits?: bigint | null;
  rolloverPercent?: number;
  thresholdPercents?: number[];
  negotiatedOverageRateMicroCents?: bigint | null;
  dailyCutoffCredits?: bigint | null;
  weeklyCutoffCredits?: bigint | null;
  dailyWarningCredits?: bigint | null;
  weeklyWarningCredits?: bigint | null;
  outagePolicy?: CreditOutagePolicyENUM;
  degradedCapCreditsMicro?: bigint | null;
}

/** Whether the plan promises a metered org more credits for this period than were granted so far. */
export function allotmentMissing(policy: Pick<ResolvedCreditPolicy, 'allotmentCredits'>, period: Pick<PeriodBalance, 'metering' | 'allotmentCredits'>): boolean {
  return policy.allotmentCredits > period.allotmentCredits && period.metering === CreditMeteringENUM.METERED;
}

/** The allotment that holds for a period: a decrease waits for the next one, so it is never less than what was granted (D31). */
export function periodAllotment(policy: Pick<ResolvedCreditPolicy, 'allotmentCredits'>, period: Pick<PeriodBalance, 'allotmentCredits'>): bigint {
  return policy.allotmentCredits > period.allotmentCredits ? policy.allotmentCredits : period.allotmentCredits;
}

/**
 * Overage an org may run up beyond its credits, all of it billed; null when
 * nothing limits it. A postpaid org without a cap continues (D30), but not while
 * its subscription was never paid for: a trial ends at its trial credits.
 */
export function overageAllowance(policy: Pick<ResolvedCreditPolicy, 'billingMode' | 'overageCapCredits'>, paid = true): bigint | null {
  if (policy.billingMode !== BillingModeENUM.POSTPAID) return 0n;
  return policy.overageCapCredits ?? (paid ? null : 0n);
}

/**
 * The PLAN-TERMS subset of an upsert — what Workstream C's
 * `OrgSubscriptionService.setEnterpriseTerms` supplies in full on every call
 * (it is the sole source of a subscribed plan's complete term set, so it never
 * partial-merges).
 *
 * `Required<...>` over an explicit Pick, not over the whole
 * `UpsertCreditPolicyInput`, and the distinction is load-bearing: it keeps the
 * exhaustiveness tripwire that forces a new BILLING TERM to be handled at
 * every plan-write call site, while structurally excluding the FLUX-UX-1 C1
 * velocity caps. Those are org-authored operational controls, not plan terms —
 * had they stayed in the Required set, every plan write (subscribe, Stripe
 * invoice.paid, Enterprise terms update) would have been forced to pass a
 * value for them, and passing the obvious `null` would silently clear the
 * org's daily and weekly caps on each one.
 */
export type PlanTermsCreditPolicyInput = Required<Pick<UpsertCreditPolicyInput, 'billingMode' | 'billingPeriod' | 'allotmentCredits' | 'overageCapCredits' | 'rolloverPercent' | 'thresholdPercents' | 'negotiatedOverageRateMicroCents'>>;

/**
 * The fields that make up an org's billing terms (PLATFORM_ADMIN only in svc).
 * Alert thresholds and velocity caps must stay out: org members edit them, they
 * never feed the credit limit, and counting them as terms would both block the
 * plan's defaults and refuse a cap on an org that has no credits yet.
 */
export const BILLING_TERMS_FIELDS = ['billingMode', 'billingPeriod', 'allotmentCredits', 'overageCapCredits', 'rolloverPercent', 'negotiatedOverageRateMicroCents'] as const satisfies ReadonlyArray<keyof UpsertCreditPolicyInput>;

export type PlanDefaultTermsInput = Required<Pick<UpsertCreditPolicyInput, (typeof BILLING_TERMS_FIELDS)[number]>>;

const big = (v: string | null): bigint | null => (v === null ? null : BigInt(v));

function fromStored(t: StoredBillingTerms): BillingTerms {
  return { ...t, allotmentCredits: BigInt(t.allotmentCredits), overageCapCredits: big(t.overageCapCredits), negotiatedOverageRateMicroCents: big(t.negotiatedOverageRateMicroCents) };
}

function toStored(t: BillingTerms): StoredBillingTerms {
  return { ...t, allotmentCredits: t.allotmentCredits.toString(), overageCapCredits: t.overageCapCredits?.toString() ?? null, negotiatedOverageRateMicroCents: t.negotiatedOverageRateMicroCents?.toString() ?? null };
}

function toResolved(row: OrgCreditPolicy): ResolvedCreditPolicy {
  return {
    orgId: row.orgId,
    billingMode: row.billingMode,
    billingPeriod: row.billingPeriod,
    allotmentCredits: row.allotmentCredits,
    overageCapCredits: row.overageCapCredits,
    rolloverPercent: row.rolloverPercent,
    thresholdPercents: row.thresholdPercents,
    negotiatedOverageRateMicroCents: row.negotiatedOverageRateMicroCents,
    dailyCutoffCredits: row.dailyCutoffCredits,
    weeklyCutoffCredits: row.weeklyCutoffCredits,
    dailyWarningCredits: row.dailyWarningCredits,
    weeklyWarningCredits: row.weeklyWarningCredits,
    outagePolicy: row.outagePolicy ?? CreditOutagePolicyENUM.FAIL_CLOSED,
    degradedCapCreditsMicro: row.degradedCapCreditsMicro ?? null,
    isDefault: false,
    metering: row.metering,
    prior: row.priorTerms && row.priorTermsUntil ? { until: row.priorTermsUntil, terms: fromStored(row.priorTerms) } : null,
  };
}

@Injectable()
export class CreditPolicyService {
  private readonly logger = new Logger(CreditPolicyService.name);

  constructor(@InjectRepository(OrgCreditPolicy) private readonly repo: Repository<OrgCreditPolicy>) {}

  async getForOrg(orgId: string, em?: EntityManager): Promise<ResolvedCreditPolicy> {
    let row: OrgCreditPolicy | null;
    try {
      row = await (em ? em.getRepository(OrgCreditPolicy) : this.repo).findOne({ where: { orgId } });
    } catch (err) {
      // RES-TOK-3: an infra-class Postgres failure here (this is the FIRST
      // read on both CreditGateService.creditVerdict and
      // CreditReservationService.reserve()'s call paths) surfaces as a
      // distinct 503 CREDIT_CHECK_UNAVAILABLE instead of an opaque 500 — see
      // creditDbError.helper.ts. A query/constraint bug is rethrown unchanged.
      translateCreditDbError(err, this.logger, 'policy.getForOrg');
    }
    if (!row) {
      return {
        orgId,
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.MONTHLY,
        allotmentCredits: 0n,
        overageCapCredits: null,
        rolloverPercent: 0,
        thresholdPercents: [80, 95],
        negotiatedOverageRateMicroCents: null,
        dailyCutoffCredits: null,
        weeklyCutoffCredits: null,
        dailyWarningCredits: null,
        weeklyWarningCredits: null,
        isDefault: true,
        metering: CreditMeteringENUM.NONE,
        prior: null,
      };
    }
    return toResolved(row);
  }

  /**
   * Partial update: writes only the fields the caller specified, in one
   * statement, so two concurrent edits of different fields both survive. Writing
   * any billing-terms field records that terms are set (once), and makes them
   * hold at once; caps and thresholds never do either.
   *
   * Change billing terms through `PeriodCloseService.changeTerms`, which first
   * closes ended periods under the old ones and then grants what an increase adds.
   */
  async upsert(orgId: string, partial: UpsertCreditPolicyInput): Promise<ResolvedCreditPolicy> {
    const patch = Object.fromEntries(Object.entries(partial).filter(([, v]) => v !== undefined)) as UpsertCreditPolicyInput;
    const setsTerms = BILLING_TERMS_FIELDS.some((f) => patch[f] !== undefined);
    return this.repo.manager.transaction(async (em) => {
      await this.ensureRow(em, orgId);
      if (setsTerms) await startMetering(em, orgId);
      await em
        .createQueryBuilder()
        .update(OrgCreditPolicy)
        .set({ ...patch, updatedAt: () => 'now()', ...(setsTerms ? { priorTerms: null, priorTermsUntil: null, billingTermsSetAt: () => 'COALESCE(billing_terms_set_at, now())' } : {}) })
        .where('org_id = :orgId', { orgId })
        .execute();
      return toResolved(await em.getRepository(OrgCreditPolicy).findOneByOrFail({ orgId }));
    });
  }

  /**
   * Writes an edit of billing terms, leaving a period switch waiting where it has
   * to (see {@link planTermsChange}), and records the overage limit and rate that
   * held until now, for what was run up under them. Call it under the org lock.
   */
  async writeTerms(em: EntityManager, orgId: string, change: UpsertCreditPolicyInput, now: Date, started: boolean): Promise<ResolvedCreditPolicy> {
    await this.ensureRow(em, orgId);
    await startMetering(em, orgId);
    const patch = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) as UpsertCreditPolicyInput;
    const before = await this.getForOrg(orgId, em);
    const { prior, ...terms } = planTermsChange(before, patch, now, started);
    const [was, is] = [termsInForce(before, now), prior?.terms ?? terms];
    if (was.billingMode !== is.billingMode || was.overageCapCredits !== is.overageCapCredits || was.negotiatedOverageRateMicroCents !== is.negotiatedOverageRateMicroCents) {
      await em.query(
        `INSERT INTO credit_limit_changes (org_id, was_billing_mode, was_overage_cap_credits, was_overage_rate_micro_cents)
         SELECT org_id, $2::billing_mode, $3::bigint, $4::bigint FROM org_credit_policy WHERE org_id = $1 AND billing_terms_set_at IS NOT NULL`,
        [orgId, was.billingMode, was.overageCapCredits?.toString() ?? null, was.negotiatedOverageRateMicroCents?.toString() ?? null],
      );
    }
    await em
      .createQueryBuilder()
      .update(OrgCreditPolicy)
      .set({ ...patch, ...terms, priorTerms: prior && toStored(prior.terms), priorTermsUntil: prior && prior.until, updatedAt: () => 'now()', billingTermsSetAt: () => 'COALESCE(billing_terms_set_at, now())' })
      .where('org_id = :orgId', { orgId })
      .execute();
    return this.getForOrg(orgId, em);
  }

  async hasBillingTerms(orgId: string): Promise<boolean> {
    return this.repo.existsBy({ orgId, billingTermsSetAt: Not(IsNull()) });
  }

  /** Writes a plan's default terms unless terms were ever set. Leaves caps and thresholds alone. Returns whether it wrote. */
  async seedBillingTerms(orgId: string, terms: PlanDefaultTermsInput): Promise<boolean> {
    return this.repo.manager.transaction(async (em) => {
      await this.ensureRow(em, orgId);
      const res = await em
        .createQueryBuilder()
        .update(OrgCreditPolicy)
        .set({ ...terms, updatedAt: () => 'now()', billingTermsSetAt: () => 'now()' })
        .where('org_id = :orgId AND billing_terms_set_at IS NULL', { orgId })
        .execute();
      await startMetering(em, orgId);
      return (res.affected ?? 0) > 0;
    });
  }

  /**
   * The only way to lift an org's credit limit, or to put it back. Asking for the
   * state the org is already in changes nothing. Returns whether it changed.
   */
  async setMetering(orgId: string, metered: boolean, reason: string, changedBy: string): Promise<boolean> {
    const metering = metered ? CreditMeteringENUM.METERED : CreditMeteringENUM.UNMETERED;
    return this.repo.manager.transaction('READ COMMITTED', async (em) => {
      await lockOrgCredits(em, orgId);
      await this.ensureRow(em, orgId);
      const res = await em
        .createQueryBuilder()
        .update(OrgCreditPolicy)
        .set({ metering, updatedAt: () => 'now()' })
        .where('org_id = :orgId AND metering <> :metering', { orgId, metering })
        .execute();
      if (!res.affected) return false;
      await em.getRepository(CreditMeteringChange).insert({ orgId, metered, reason, changedBy });
      this.logger.warn(`token_svc.credit.metering org=${orgId} metering=${metering} by=${changedBy}`);
      return true;
    });
  }

  async getLatestMeteringChange(orgId: string): Promise<LatestMeteringChange | null> {
    const row = await this.repo.manager
      .getRepository(CreditMeteringChange)
      .findOne({ where: { orgId }, order: { changedAt: 'DESC' } });
    if (!row) return null;
    return {
      metered: row.metered,
      reason: row.reason,
      changedBy: row.changedBy,
      changedAt: row.changedAt,
    };
  }

  private async ensureRow(em: EntityManager, orgId: string): Promise<void> {
    await em.query(`INSERT INTO org_credit_policy (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [orgId]);
  }
}
