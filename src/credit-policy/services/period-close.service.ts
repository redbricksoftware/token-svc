import { Injectable, Logger, Optional, UnprocessableEntityException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { BillingModeENUM, DiscountScopeTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { DiscountsService, orgDiscountToRule } from '../../discounts/services/discounts.service.js';
import { isDiscountActiveInPeriod } from '../../discounts/services/discount-rating.service.js';
import { roundDiv } from '../../credit/shared/credit.helpers.js';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditOverageStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditGrantDraw } from '../../credit/entities/credit-grant-draw.entity.js';
import { CreditPeriodClose } from '../../credit/entities/credit-period-close.entity.js';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { floorToWholeCredits } from '../../credit/shared/credit.helpers.js';
import {
  grantedAllotment,
  grantsForEnded,
  hasLiveGrant,
  isPlanAllotment,
  ledgerWindows,
  loadLedgerState,
  lockOrgCredits,
  planCovers,
  readSpend,
  settleWindow,
  spendSegments,
  type LedgerState,
  type LedgerWindow,
} from '../../credit/shared/period-ledger.js';
import { planAllotmentIdempotencyKey, resolveBillingPeriod } from '../../shared/credit-period.helpers.js';
import { overageRunUp } from '../shared/overage.js';
import { planTermsChange, termsInForce, type BillingTerms, type TermsState } from '../shared/terms-change.js';
import { OVERAGE_CLOSED } from '../../alerts/entities/credit-alert-state.entity.js';
import { CreditMeteringENUM } from '../../credit/shared/credit-metering.enum.js';
import { CreditPolicyService, overageAllowance, type ResolvedCreditPolicy, type UpsertCreditPolicyInput } from './credit-policy.service.js';

export interface PeriodCloseResult {
  periodKey: string;
  periodSpentCredits: bigint;
  allotmentCredits: bigint;
  rolledOutCredits: bigint;
  overageCredits: bigint;
  nextAllotmentGranted: boolean;
}

@Injectable()
export class PeriodCloseService {
  private readonly logger = new Logger(PeriodCloseService.name);

  constructor(
    private readonly ds: DataSource,
    private readonly policy: CreditPolicyService,
    private readonly grantSvc: CreditGrantService,
    private readonly pricing: CreditPricingService,
    @Optional() private readonly discountsService?: DiscountsService,
  ) {}

  async closeThrough(orgId: string, now: Date = new Date()): Promise<PeriodCloseResult[]> {
    const closed = await this.closeEnded(orgId, now);
    await this.ds.transaction('READ COMMITTED', async (em) => {
      await lockOrgCredits(em, orgId);
      await this.grantAllotment(em, orgId, await this.policy.getForOrg(orgId, em), now);
    });
    return closed;
  }

  async closeEnded(orgId: string, now: Date = new Date()): Promise<PeriodCloseResult[]> {
    const peg = await this.pricing.currentOrNull();
    const closed: PeriodCloseResult[] = [];
    for (;;) {
      const r = await this.ds.transaction('READ COMMITTED', (em) => this.closeNext(em, orgId, now, peg));
      if (!r) return closed;
      closed.push(r);
      this.logger.log(`token_svc.credit.period_close org=${orgId} period=${r.periodKey} spent=${r.periodSpentCredits} rolledOut=${r.rolledOutCredits} overage=${r.overageCredits} nextAllotmentGranted=${r.nextAllotmentGranted}`);
    }
  }

  async changeTerms(orgId: string, change: UpsertCreditPolicyInput): Promise<ResolvedCreditPolicy> {
    await this.assertTermsLeaveALimit(orgId, change);
    for (;;) {
      await this.closeEnded(orgId);
      const updated = await this.ds.transaction('READ COMMITTED', async (em) => {
        await lockOrgCredits(em, orgId);
        const now = new Date();
        const state = await loadLedgerState(em, orgId);
        const { ended, open } = ledgerWindows(state, now);
        if (ended.length) return null;
        const started = hasBegun(state, await this.policy.getForOrg(orgId, em), open, now);
        const policy = await this.policy.writeTerms(em, orgId, change, now, started);
        await this.grantAllotment(em, orgId, policy, now);
        return policy;
      });
      if (updated) return updated;
    }
  }

  async assertTermsLeaveALimit(orgId: string, change: UpsertCreditPolicyInput): Promise<void> {
    const now = new Date();
    const before = await this.policy.getForOrg(orgId);
    const state = await loadLedgerState(this.ds.manager, orgId);
    const started = hasBegun(state, before, ledgerWindows(state, now).open, now);
    const after = planTermsChange(before, Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)), now, started);
    const usable = (p: BillingTerms): boolean => p.allotmentCredits > 0n || overageAllowance(p) !== 0n;
    const stops = (was: BillingTerms, is: BillingTerms): boolean => !usable(is) && (state.metering !== CreditMeteringENUM.METERED || usable(was));
    if (!stops(before, after) && !stops(termsInForce(before, now), termsInForce(after, now))) return;
    if (state.metering === CreditMeteringENUM.UNMETERED || hasLiveGrant(state, now)) return;
    throw new UnprocessableEntityException(
      `Saving these billing terms for org ${orgId} would leave it with no usable credit limit (no allotment, no overage allowed, 0 live granted credits). Issue a credit grant for the org first, or include an allotmentCredits > 0 or POSTPAID billing with an overageCapCredits other than 0 in this same update, then retry.`,
    );
  }

  async ensureAllotment(orgId: string, at: Date): Promise<boolean> {
    return this.ds.transaction('READ COMMITTED', async (em) => {
      await lockOrgCredits(em, orgId);
      const policy = await this.policy.getForOrg(orgId, em);
      if (resolveBillingPeriod(termsInForce(policy, at).billingPeriod, at).periodEnd <= new Date()) return false;
      return this.grantAllotment(em, orgId, policy, at);
    });
  }

  private async closeNext(em: EntityManager, orgId: string, now: Date, peg: bigint | null): Promise<PeriodCloseResult | null> {
    await lockOrgCredits(em, orgId);
    const written = await this.policy.getForOrg(orgId, em);
    const state = await loadLedgerState(em, orgId);
    const w = ledgerWindows(state, now).ended.at(0);
    if (!w) return null;
    const policy = termsInForce(written, w.start);

    const ranges = spendSegments(state, w);
    const { spentMicro } = await readSpend(em, orgId, ranges, w.start);
    const settled = settleWindow(
      grantsForEnded(state.grants, w),
      ranges.map((r, i) => ({ ...r, spentMicro: spentMicro[i] })),
      state.termsSetAt,
    );

    const allotmentGrants = state.grants.filter((g) => isPlanAllotment(g) && g.periodKey === w.periodKey);
    const allotment = allotmentGrants.reduce((sum, g) => sum + g.amountCredits, 0n);
    const unused = allotmentGrants.reduce((sum, g) => sum + (settled.left.get(g.id) ?? 0n), 0n);
    const rolloverCap = (allotment * BigInt(policy.rolloverPercent)) / 100n;
    const rolledOut = unused < rolloverCap ? unused : rolloverCap;

    const runUp = overageRunUp(settled.billable, state.limitChanges, policy, true);
    const overage = await this.billableOverage(em, orgId, w.periodKey, policy, planCovers(state, w), runUp.credits);

    const close = await em.getRepository(CreditPeriodClose).save(
      em.getRepository(CreditPeriodClose).create({
        orgId,
        periodKey: w.periodKey,
        periodStart: w.start,
        periodEnd: w.end,
        billingMode: policy.billingMode,
        allotmentCredits: allotment,
        spentMicro: settled.spentMicro,
        uncoveredCredits: settled.uncoveredCredits,
        overageCredits: overage,
        rolloverCredits: rolledOut,
      }),
    );
    await em.getRepository(CreditGrantDraw).insert([...settled.draws].map(([grantId, credits]) => ({ orgId, closeId: close.id, grantId, credits })));

    if (overage > 0n) {
      let effectiveOverageRate = runUp.rateMicroCents ?? peg;
      if (effectiveOverageRate !== null && effectiveOverageRate > 0n && this.discountsService) {
        const active = await this.discountsService.getActiveDiscountsForBillingOrg(orgId);
        const overageRules = active
          .map(orgDiscountToRule)
          .filter((r) => r.scopeType === DiscountScopeTypeENUM.CREDIT_OVERAGE && r.percentBps !== null && isDiscountActiveInPeriod(r, w.start, w.end))
          .sort((a, b) => a.applyOrder - b.applyOrder);
        for (const rule of overageRules) {
          if (rule.percentBps === null) continue;
          const cut = roundDiv(effectiveOverageRate * BigInt(rule.percentBps), 10_000n);
          effectiveOverageRate = effectiveOverageRate > cut ? effectiveOverageRate - cut : 0n;
        }
      }
      const inserted: Array<{ id: string }> = await em.query(
        `INSERT INTO credit_overage (org_id, period_key, period_start, period_end, overage_credits, billing_mode, status, close_id, rate_micro_cents, computed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
         ON CONFLICT (org_id, period_key) WHERE close_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [orgId, w.periodKey, w.start, w.end, overage.toString(), BillingModeENUM.POSTPAID, CreditOverageStatusENUM.PENDING, close.id, effectiveOverageRate?.toString() ?? null],
      );
      if (inserted.length > 0) {
        await em.query(
          `INSERT INTO credit_alert_state (org_id, period_key, threshold_kind, spent_credits, allotment_credits)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (org_id, period_key, threshold_kind) DO NOTHING`,
          [orgId, w.periodKey, OVERAGE_CLOSED, overage.toString(), allotment.toString()],
        );
      }
    }

    if (rolledOut > 0n) await this.grantRollover(em, orgId, w, termsInForce(written, w.end), rolledOut);
    const nextAllotmentGranted = await this.grantAllotment(em, orgId, written, w.end);

    return { periodKey: w.periodKey, periodSpentCredits: floorToWholeCredits(settled.spentMicro), allotmentCredits: allotment, rolledOutCredits: rolledOut, overageCredits: overage, nextAllotmentGranted };
  }

  private async billableOverage(em: EntityManager, orgId: string, periodKey: string, policy: ResolvedCreditPolicy, planCovered: boolean, overage: bigint): Promise<bigint> {
    if (overage === 0n) return 0n;
    if (policy.allotmentCredits > 0n && !planCovered) {
      this.logger.warn(`token_svc.credit.period_close org=${orgId} periodKey=${periodKey} spent ${overage} credits beyond its grants, but its plan allotment was never granted for that period — not billed, check by hand`);
      return 0n;
    }
    const [{ n }]: Array<{ n: string }> = await em.query(`SELECT COALESCE(SUM(overage_credits), 0)::text AS n FROM credit_overage WHERE org_id = $1 AND period_key = $2 AND status <> $3`, [orgId, periodKey, CreditOverageStatusENUM.PENDING]);
    const invoiced = BigInt(n);
    return overage > invoiced ? overage - invoiced : 0n;
  }

  private async grantRollover(em: EntityManager, orgId: string, closed: { periodKey: string; start: Date; end: Date }, policy: ResolvedCreditPolicy, credits: bigint): Promise<void> {
    const next = resolveBillingPeriod(policy.billingPeriod, closed.end);
    await this.grantSvc.grant(
      {
        orgId,
        source: CreditGrantSourceENUM.ROLLOVER,
        amountCredits: credits,
        periodKey: next.periodKey,
        expiresAt: next.periodEnd,
        idempotencyKey: `rollover:${orgId}:${closed.periodKey}`,
      },
      em,
    );
  }

  private async grantAllotment(em: EntityManager, orgId: string, written: ResolvedCreditPolicy, at: Date): Promise<boolean> {
    const policy = termsInForce(written, at);
    if (policy.allotmentCredits <= 0n) return false;
    const { periodKey, periodEnd } = resolveBillingPeriod(policy.billingPeriod, at);
    const key = planAllotmentIdempotencyKey(orgId, periodKey);
    const granted = grantedAllotment(await loadLedgerState(em, orgId), at);
    if (granted >= policy.allotmentCredits || (granted > 0n && periodEnd <= new Date())) return true;
    await this.grantSvc.grant(
      {
        orgId,
        source: CreditGrantSourceENUM.PLAN_ALLOTMENT,
        amountCredits: policy.allotmentCredits - granted,
        periodKey,
        expiresAt: periodEnd,
        idempotencyKey: granted === 0n ? key : `${key}:to:${policy.allotmentCredits}`,
      },
      em,
    );
    return true;
  }
}

function hasBegun(state: LedgerState, terms: TermsState, open: LedgerWindow, now: Date): boolean {
  return state.termsSetAt !== null && (termsInForce(terms, now).allotmentCredits === 0n || planCovers(state, open));
}
