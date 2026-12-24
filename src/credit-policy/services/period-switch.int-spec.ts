import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { SubscriptionStatusENUM } from '@redbricksoftware/token-svc-shared-dto/enums/subscriptionStatus.enum';
import { StripeEvent } from '../../billing/entities/stripe-event.entity.js';
import { BillingReconcilerScheduler } from '../../billing/schedulers/billing-reconciler.scheduler.js';
import { StripeEventService } from '../../billing/services/stripe-event.service.js';
import { CreditGrant } from '../../credit/entities/credit-grant.entity.js';
import type { UpsertCreditPolicyInput } from './credit-policy.service.js';
import { creditKit, DAY, type CreditKit } from '../../../test/helpers/creditKit.js';
import { resolveBillingPeriod } from '../../shared/credit-period.helpers.js';
import { toCreditPolicyDTO } from '../shared/serializers.js';

jest.setTimeout(180_000);

const { PREPAID, POSTPAID } = BillingModeENUM;
const { MONTHLY, QUARTERLY } = CreditBillingPeriodENUM;
let k: CreditKit;
beforeAll(async () => {
  k = await creditKit();
}, 120_000);
afterAll(async () => {
  await k?.ds.destroy();
});

const now = new Date();
const month = resolveBillingPeriod(MONTHLY, now);
const quarter = resolveBillingPeriod(QUARTERLY, now);
const inNextQuarter = new Date(quarter.periodEnd.getTime() + DAY);
const monthsLeft = quarter.periodEnd.getUTCMonth() + 12 * (quarter.periodEnd.getUTCFullYear() - now.getUTCFullYear()) - now.getUTCMonth();

interface Allotment {
  key: string;
  amount: number;
}
const allotments = (orgId: string) =>
  k.ds.query<Allotment[]>(`SELECT period_key AS key, amount_credits::int AS amount FROM credit_grants WHERE org_id = $1 AND source = 'PLAN_ALLOTMENT' AND metadata ->> 'trial' IS NULL ORDER BY expires_at, granted_at`, [orgId]);
const granted = async (orgId: string, at = new Date()) => (await k.gate.creditVerdict(orgId, at)).grantedCredits;

async function org(terms: UpsertCreditPolicyInput): Promise<string> {
  const orgId = await k.org();
  await k.policy.upsert(orgId, { billingMode: PREPAID, ...terms });
  await k.close.closeThrough(orgId);
  return orgId;
}

/** D32: only one allotment is ever granted for a period. */
describe('switching between monthly and quarterly billing', () => {
  it('monthly to quarterly: the months of this quarter go on as they were, then one quarterly allotment', async () => {
    const orgId = await org({ billingPeriod: MONTHLY, allotmentCredits: 100n });
    await k.close.changeTerms(orgId, { billingPeriod: QUARTERLY, allotmentCredits: 300n });
    expect(await allotments(orgId)).toEqual([{ key: month.periodKey, amount: 100 }]);
    expect(await granted(orgId)).toBe(100n);

    const closed = await k.close.closeThrough(orgId, inNextQuarter);
    expect(closed).toHaveLength(monthsLeft);
    expect(closed.map((c) => c.allotmentCredits)).toEqual(closed.map(() => 100n));
    const all = await allotments(orgId);
    expect(all.map((a) => a.amount)).toEqual([...closed.map(() => 100), 300]);
    expect(all.at(-1)?.key).toBe(quarter.nextPeriodKey);
    expect(await granted(orgId, inNextQuarter)).toBe(300n);
  });

  it('quarterly to monthly: the quarter ends first', async () => {
    const orgId = await org({ billingPeriod: QUARTERLY, allotmentCredits: 300n });
    await k.close.changeTerms(orgId, { billingPeriod: MONTHLY, allotmentCredits: 100n });
    const closed = await k.close.closeThrough(orgId, inNextQuarter);
    expect(closed.map((c) => c.periodKey)).toEqual([quarter.periodKey]);
    expect(await allotments(orgId)).toEqual([
      { key: quarter.periodKey, amount: 300 },
      { key: resolveBillingPeriod(MONTHLY, inNextQuarter).periodKey, amount: 100 },
    ]);
  });

  it('without the daily run, a spend check right after the switch sees the new period', async () => {
    const orgId = await org({ billingPeriod: QUARTERLY, allotmentCredits: 300n });
    await k.close.changeTerms(orgId, { billingPeriod: MONTHLY, allotmentCredits: 100n });
    await k.spend(orgId, new Date(), 250);
    expect(await granted(orgId, inNextQuarter)).toBe(100n);
    const { periodStart, periodEnd } = resolveBillingPeriod(MONTHLY, inNextQuarter);
    await k.reservations.reserve(orgId, '1000000', inNextQuarter);
    const holds: unknown = await k.ds.query(`SELECT period_start, period_end FROM credit_reservations WHERE org_id = $1`, [orgId]);
    expect(holds).toEqual([{ period_start: periodStart, period_end: periodEnd }]);
  });

  it('back and forth grants nothing extra', async () => {
    const orgId = await org({ billingPeriod: MONTHLY, allotmentCredits: 100n });
    for (const change of [{ billingPeriod: QUARTERLY, allotmentCredits: 300n }, { billingPeriod: MONTHLY }, { billingPeriod: QUARTERLY, allotmentCredits: 300n }, { allotmentCredits: 400n }]) await k.close.changeTerms(orgId, change);
    expect(await allotments(orgId)).toEqual([{ key: month.periodKey, amount: 100 }]);
    await k.close.changeTerms(orgId, { billingPeriod: MONTHLY });
    expect(await k.policy.getForOrg(orgId)).toMatchObject({ billingPeriod: MONTHLY, allotmentCredits: 100n, prior: null });
  });

  it('two switches at the same moment, with spend checks', async () => {
    for (let i = 0; i < 10; i++) {
      const orgId = await org({ billingPeriod: MONTHLY, allotmentCredits: 100n });
      const switchTo = (billingPeriod: CreditBillingPeriodENUM, allotmentCredits: bigint) => k.close.changeTerms(orgId, { billingPeriod, allotmentCredits });
      await Promise.all([switchTo(QUARTERLY, 300n), switchTo(CreditBillingPeriodENUM.ANNUALLY, 1200n), k.reservations.reserve(orgId, '1'), k.close.closeThrough(orgId)]);
      expect(await allotments(orgId)).toEqual([{ key: month.periodKey, amount: 100 }]);
    }
  });

  it('a cap saved with the switch holds for the running period at once, higher or lower (D41)', async () => {
    const terms = { billingMode: POSTPAID, billingPeriod: QUARTERLY, allotmentCredits: 300n, overageCapCredits: 500n };
    const wider = await org(terms);
    const tighter = await org(terms);
    await k.close.changeTerms(wider, { billingPeriod: MONTHLY, allotmentCredits: 100n, overageCapCredits: null });
    await k.close.changeTerms(tighter, { billingPeriod: MONTHLY, allotmentCredits: 100n, overageCapCredits: 200n });
    const overage = async (orgId: string) => {
      await k.spend(orgId, new Date(), 2000);
      return (await k.close.closeThrough(orgId, inNextQuarter)).map((c) => c.overageCredits);
    };
    expect(await overage(wider)).toEqual([1700n]);
    expect(await overage(tighter)).toEqual([200n]);
  });

  it('a new org gets its first period at once', async () => {
    const orgId = await k.org();
    await k.close.changeTerms(orgId, { billingPeriod: QUARTERLY, allotmentCredits: 300n });
    expect(await allotments(orgId)).toEqual([{ key: quarter.periodKey, amount: 300 }]);
  });

  it('an invoice paid while the switch waits opens the running period, under its own terms', async () => {
    const orgId = await k.customerOrg();
    const end = Date.now() + DAY;
    await k.policy.upsert(orgId, { billingMode: PREPAID, billingPeriod: MONTHLY, allotmentCredits: 100n });
    await k.close.closeThrough(orgId);
    await k.close.changeTerms(orgId, { billingPeriod: QUARTERLY, allotmentCredits: 300n });
    const sub = k.stripeSub(orgId, 'a', 'active', Date.now(), end);
    await k.send('invoice.paid', k.invoice(sub, Date.now(), end, 5000));
    expect(await allotments(orgId)).toEqual([{ key: month.periodKey, amount: 100 }]);
  });

  it('while the switch waits, verdict and reservation go by the running terms, with the new cap', async () => {
    const orgId = await org({ billingMode: POSTPAID, billingPeriod: MONTHLY, allotmentCredits: 100n, overageCapCredits: 500n });
    await k.close.changeTerms(orgId, { billingPeriod: QUARTERLY, allotmentCredits: 300n, overageCapCredits: 900n });
    const limits = async (at?: Date) => {
      const { allotmentCredits, overageCapCredits, effectiveLimitCredits } = await k.gate.creditVerdict(orgId, at);
      return { allotmentCredits, overageCapCredits, effectiveLimitCredits };
    };
    expect(await limits()).toEqual({ allotmentCredits: 100n, overageCapCredits: 900n, effectiveLimitCredits: 1000n });
    expect(await limits(inNextQuarter)).toEqual({ allotmentCredits: 300n, overageCapCredits: 900n, effectiveLimitCredits: 1200n });

    expect(await k.reservations.reserve(orgId, '1001000000')).toMatchObject({ canProceed: false, allotmentCredits: 100n });
    expect(await k.reservations.reserve(orgId, '1000000000')).toMatchObject({ canProceed: true, allotmentCredits: 100n });
  });

  describe('changing the overage limit while the switch waits (D41)', () => {
    const waiting = async (overageCapCredits: bigint | null) => {
      const orgId = await org({ billingMode: POSTPAID, billingPeriod: MONTHLY, allotmentCredits: 100n, overageCapCredits });
      await k.close.changeTerms(orgId, { billingPeriod: QUARTERLY, allotmentCredits: 300n });
      return orgId;
    };
    const pause = () => new Promise((r) => setTimeout(r, 20)); // so that spending and edits do not share a millisecond
    const setCap = async (orgId: string, overageCapCredits: bigint | null) => {
      await pause();
      const policy = await k.close.changeTerms(orgId, { overageCapCredits });
      await pause();
      return policy;
    };
    const maySpend = async (orgId: string) => (await k.gate.creditVerdict(orgId)).canProceed;
    const billedThisMonth = async (orgId: string) => (await k.close.closeThrough(orgId, inNextQuarter)).find((c) => c.periodKey === month.periodKey)?.overageCredits;

    it('raised for a customer who is stopped: goes on at once, all of it billed', async () => {
      const orgId = await waiting(50n);
      await k.spend(orgId, new Date(), 150);
      expect(await maySpend(orgId)).toBe(false);
      await setCap(orgId, 200n);
      expect(await maySpend(orgId)).toBe(true);
      await k.spend(orgId, new Date(), 120);
      expect(await billedThisMonth(orgId)).toBe(170n);
    });

    it('lowered below what was already spent: stops at once, what was run up is billed; raised again: goes on', async () => {
      const orgId = await waiting(500n);
      await k.spend(orgId, new Date(), 400);
      await setCap(orgId, 50n);
      expect(await maySpend(orgId)).toBe(false);
      await setCap(orgId, 500n);
      expect(await maySpend(orgId)).toBe(true);
      await k.spend(orgId, new Date(), 100);
      expect(await billedThisMonth(orgId)).toBe(400n);
    });

    it('the response shows one limit, for now and after the switch, and when the rest starts', async () => {
      const orgId = await waiting(50n);
      const saved = toCreditPolicyDTO(await setCap(orgId, 200n));
      const { prior } = await k.policy.getForOrg(orgId);
      expect(saved).toMatchObject({ billingPeriod: QUARTERLY, allotmentCredits: '300', overageCapCredits: '200', termsEffectiveAt: prior?.until.toISOString() });
      expect(await k.gate.creditVerdict(orgId)).toMatchObject({ allotmentCredits: 100n, overageCapCredits: 200n });
      expect(await k.gate.creditVerdict(orgId, inNextQuarter)).toMatchObject({ allotmentCredits: 300n, overageCapCredits: 200n });
    });

    it('beside other edits, a close and spend checks: no edit is lost, and now and later never differ', async () => {
      for (let i = 0; i < 10; i++) {
        const orgId = await waiting(50n);
        await Promise.all([
          k.close.changeTerms(orgId, { overageCapCredits: 200n }),
          k.close.changeTerms(orgId, { allotmentCredits: 400n }),
          k.close.changeTerms(orgId, { overageCapCredits: 300n }),
          k.close.closeThrough(orgId),
          k.reservations.reserve(orgId, '1'),
        ]);
        const { prior, overageCapCredits, allotmentCredits } = await k.policy.getForOrg(orgId);
        expect([200n, 300n]).toContain(overageCapCredits);
        expect(prior?.terms).toMatchObject({ billingPeriod: MONTHLY, allotmentCredits: 100n, overageCapCredits });
        expect(allotmentCredits).toBe(400n);
        expect(await allotments(orgId)).toEqual([{ key: month.periodKey, amount: 100 }]);
      }
    });

    it('while last month is still to be closed: that month keeps the limit it had', async () => {
      const orgId = await waiting(50n);
      const lastMonth = resolveBillingPeriod(MONTHLY, new Date(month.periodStart.getTime() - 1));
      await k.ds.query(`DELETE FROM credit_grants WHERE org_id = $1`, [orgId]);
      await k.grants.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey: lastMonth.periodKey, expiresAt: lastMonth.periodEnd });
      await k.ds.query(`UPDATE credit_grants SET granted_at = $2 WHERE org_id = $1`, [orgId, lastMonth.periodStart]);
      await k.ds.query(`UPDATE org_credit_policy SET billing_terms_set_at = $2 WHERE org_id = $1`, [orgId, lastMonth.periodStart]);
      await k.spend(orgId, new Date(lastMonth.periodStart.getTime() + DAY), 400);
      await Promise.all([setCap(orgId, 200n), k.close.closeThrough(orgId)]);
      const billed: unknown = await k.ds.query(`SELECT period_key AS key, overage_credits::int AS credits FROM credit_overage WHERE org_id = $1`, [orgId]);
      expect(billed).toEqual([{ key: lastMonth.periodKey, credits: 50 }]);
      expect(await k.gate.creditVerdict(orgId)).toMatchObject({ allotmentCredits: 100n, overageCapCredits: 200n });
    });
  });

  it('while the switch waits, the reconciler makes up a missed allotment of the running period', async () => {
    const orgId = await k.customerOrg();
    await k.policy.upsert(orgId, { billingMode: PREPAID, billingPeriod: MONTHLY, allotmentCredits: 100n });
    await k.subsRepo.update({ organizationId: orgId }, { status: SubscriptionStatusENUM.ACTIVE, activatedAt: new Date(), currentPeriodEnd: new Date(Date.now() - 1000) });
    await k.close.closeThrough(orgId);
    await k.close.changeTerms(orgId, { billingPeriod: QUARTERLY, allotmentCredits: 300n });
    await k.ds.query(`DELETE FROM credit_grants WHERE org_id = $1`, [orgId]); // as if it had been missed
    const reconciler = new BillingReconcilerScheduler(null as never, null as never, k.subs, k.policy, k.grants, k.ds.getRepository(CreditGrant), k.lifecycle, new StripeEventService(k.ds.getRepository(StripeEvent)), k.trueUp);
    expect((await reconciler.reconcile()).healed).toBeGreaterThan(0);
    expect(await allotments(orgId)).toEqual([{ key: month.periodKey, amount: 100 }]);
  });

  it('the policy shows what was saved and when it starts', async () => {
    const orgId = await org({ billingPeriod: QUARTERLY, allotmentCredits: 300n });
    const saved = toCreditPolicyDTO(await k.close.changeTerms(orgId, { billingPeriod: MONTHLY, allotmentCredits: 100n }));
    expect(saved).toMatchObject({ billingPeriod: MONTHLY, allotmentCredits: '100', termsEffectiveAt: quarter.periodEnd.toISOString() });
    expect((await k.gate.creditVerdict(orgId)).allotmentCredits).toBe(300n);
    expect(toCreditPolicyDTO(await k.policy.getForOrg(orgId), inNextQuarter).termsEffectiveAt).toBeNull();
  });
});
