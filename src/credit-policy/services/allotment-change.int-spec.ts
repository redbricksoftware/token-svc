import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { creditKit, DAY, type CreditKit } from '../../../test/helpers/creditKit.js';
import { lockOrgCredits } from '../../credit/shared/period-ledger.js';
import { planAllotmentIdempotencyKey, resolveBillingPeriod } from '../../shared/credit-period.helpers.js';

jest.setTimeout(180_000);

const { PREPAID, POSTPAID } = BillingModeENUM;
let k: CreditKit;
beforeAll(async () => {
  k = await creditKit();
}, 120_000);
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await k?.ds.destroy();
});

const period = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
const nextMonth = new Date(period.periodEnd.getTime() + DAY);
const granted = async (orgId: string, at = new Date()) => (await k.gate.creditVerdict(orgId, at)).grantedCredits;
const allotments = async (orgId: string) => (await k.allotments(orgId)).sort((a, b) => b - a);

async function org(allotmentCredits = 1000n, billingMode = PREPAID): Promise<string> {
  const orgId = await k.org();
  await k.policy.upsert(orgId, { billingMode, allotmentCredits });
  await k.close.closeThrough(orgId);
  return orgId;
}

/** D31: an increase counts at once, by granting the difference; a decrease waits for the next period. */
describe('changing the credit allotment in the middle of a period', () => {
  it.each<[string, bigint[], number[], bigint]>([
    ['up', [3000n], [2000, 1000], 3000n],
    ['down', [400n], [1000], 400n],
    ['down to 0', [0n], [1000], 0n],
    ['the same again', [1000n, 1000n], [1000], 1000n],
    ['up, down, up to the same: granted once', [3000n, 1000n, 3000n], [2000, 1000], 3000n],
    ['up, down, up again in part', [3000n, 1000n, 2500n], [2000, 1000], 2500n],
    ['up in two steps', [1500n, 3000n], [1500, 1000, 500], 3000n],
    ['down, then up above the start', [400n, 1200n], [1000, 200], 1200n],
  ])('%s', async (_name, edits, grants, next) => {
    const orgId = await org();
    for (const allotmentCredits of edits) await k.close.changeTerms(orgId, { allotmentCredits });
    expect(await allotments(orgId)).toEqual(grants);
    const now = grants.reduce((a, b) => a + b, 0);
    expect(await granted(orgId)).toBe(BigInt(now));
    await k.close.closeThrough(orgId); // the daily run changes nothing
    expect(await granted(orgId)).toBe(BigInt(now));
    const [closed] = await k.close.closeThrough(orgId, nextMonth);
    expect(closed.allotmentCredits).toBe(BigInt(now));
    expect(await granted(orgId, nextMonth)).toBe(next);
  });

  it('two edits at the same moment never grant more than the larger one', async () => {
    for (let i = 0; i < 10; i++) {
      const orgId = await org();
      await Promise.all([3000n, 2000n, 3000n].map((allotmentCredits) => k.close.changeTerms(orgId, { allotmentCredits })));
      expect(await granted(orgId)).toBe(3000n);
    }
  });

  it('waits for the org lock, and changes nothing before it has it', async () => {
    const orgId = await org();
    const lock = k.ds.createQueryRunner();
    // Taken after the ended periods are closed, which needs the lock as well.
    jest.spyOn(k.close, 'closeEnded').mockImplementationOnce(async (id, now) => {
      const closed = await k.close.closeEnded(id, now); // the real one
      await lock.startTransaction();
      await lockOrgCredits(lock.manager, orgId);
      return closed;
    });
    let done = false;
    const edit = k.close.changeTerms(orgId, { allotmentCredits: 3000n }).then(() => (done = true));
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false);
    expect((await k.policy.getForOrg(orgId)).allotmentCredits).toBe(1000n);
    await lock.commitTransaction();
    await lock.release();
    await edit;
    expect(await allotments(orgId)).toEqual([2000, 1000]);
  });

  it('an invoice that read the smaller allotment and opens the month first is made up for', async () => {
    const orgId = await k.org();
    await k.policy.upsert(orgId, { billingMode: PREPAID, allotmentCredits: 3000n });
    const { periodKey, periodEnd } = period;
    const first = { orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 1000n, periodKey, expiresAt: periodEnd, idempotencyKey: planAllotmentIdempotencyKey(orgId, periodKey) };
    await Promise.all([k.grants.grant(first), k.close.ensureAllotment(orgId, new Date())]);
    await k.close.ensureAllotment(orgId, new Date());
    expect(await granted(orgId)).toBe(3000n);
  });

  it.each(['a paid invoice', 'a top-up'] as const)('%s waits for a clawback that is being written, and is not touched by it (902-04)', async (kind) => {
    const orgId = await k.customerOrg();
    await k.policy.upsert(orgId, { billingMode: PREPAID, allotmentCredits: 1000n });
    const sub = k.stripeSub(orgId, 'a', 'active', Date.now(), Date.now() + 30 * DAY);
    const amounts = async () => (await k.ds.query<Array<{ n: number }>>(`SELECT amount_credits::int AS n FROM credit_grants WHERE org_id = $1 ORDER BY granted_at`, [orgId])).map((r) => r.n);
    let granting: Promise<unknown> = Promise.resolve();
    await k.ds.transaction(async (clawback) => {
      await lockOrgCredits(clawback, orgId);
      granting = kind === 'a top-up' ? k.grants.grant({ orgId, source: CreditGrantSourceENUM.TOP_UP, amountCredits: 1000n }) : k.send('invoice.paid', k.invoice(sub, Date.now(), Date.now() + 30 * DAY, 5000));
      await new Promise((r) => setTimeout(r, 300));
      expect(await amounts()).toEqual([]);
      await clawback.query(`INSERT INTO credit_grants (org_id, source, amount_credits) VALUES ($1, 'ADJUSTMENT', -400)`, [orgId]);
    });
    await granting;
    expect(await amounts()).toEqual([-400, 1000]);
    await k.close.ensureAllotment(orgId, new Date());
    expect((await k.gate.creditVerdict(orgId)).remainingCredits).toBe(kind === 'a top-up' ? 2000n : 1000n);
  });

  it('a period that ends during the edit is closed under the old terms', async () => {
    const orgId = await k.org();
    await k.policy.upsert(orgId, { billingMode: POSTPAID, allotmentCredits: 100n, overageCapCredits: 500n });
    const last = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date(period.periodStart.getTime() - 1));
    await k.grants.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey: last.periodKey, expiresAt: last.periodEnd, idempotencyKey: planAllotmentIdempotencyKey(orgId, last.periodKey) });
    await k.ds.query(`UPDATE credit_grants SET granted_at = $2 WHERE org_id = $1`, [orgId, last.periodStart]);
    await k.ds.query(`UPDATE org_credit_policy SET billing_terms_set_at = $2 WHERE org_id = $1`, [orgId, last.periodStart]);
    await k.spend(orgId, new Date(last.periodStart.getTime() + DAY), 150);
    jest.spyOn(k.close, 'closeEnded').mockResolvedValueOnce([]); // it had not ended yet when the edit looked
    await k.close.changeTerms(orgId, { billingMode: PREPAID, overageCapCredits: null, allotmentCredits: 300n });
    const closes: unknown = await k.ds.query(`SELECT period_key AS key, billing_mode AS mode, allotment_credits::int AS allotment FROM credit_period_closes WHERE org_id = $1`, [orgId]);
    expect(closes).toEqual([{ key: last.periodKey, mode: POSTPAID, allotment: 100 }]);
    expect(await k.ds.query(`SELECT period_key AS key, overage_credits::int AS credits FROM credit_overage WHERE org_id = $1`, [orgId])).toEqual([{ key: last.periodKey, credits: 50 }]);
    expect(await allotments(orgId)).toEqual([200, 100, 100]); // last month, this month as the close opened it, and the increase
  });

  it('an increase while the month is being opened by an invoice, the daily run and a spend check', async () => {
    for (let i = 0; i < 10; i++) {
      const orgId = await k.customerOrg();
      await k.policy.upsert(orgId, { billingMode: PREPAID, allotmentCredits: 1000n });
      const sub = k.stripeSub(orgId, 'a', 'active', Date.now(), Date.now() + 30 * DAY);
      await Promise.all([k.send('invoice.paid', k.invoice(sub, Date.now(), Date.now() + 30 * DAY, 5000)), k.close.changeTerms(orgId, { allotmentCredits: 3000n }), k.close.closeThrough(orgId), k.reservations.reserve(orgId, '1')]);
      expect(await granted(orgId)).toBe(3000n);
    }
  });

  it('a clawback is not undone by an increase', async () => {
    const orgId = await org();
    await k.grants.grant({ orgId, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -600n });
    await k.close.changeTerms(orgId, { allotmentCredits: 1500n });
    expect(await granted(orgId)).toBe(900n);
  });

  it('rollover is earned on the whole allotment of the period', async () => {
    const orgId = await org();
    await k.close.changeTerms(orgId, { allotmentCredits: 3000n, rolloverPercent: 50 });
    await k.spend(orgId, new Date(), 1100);
    const [closed] = await k.close.closeThrough(orgId, nextMonth);
    expect(closed).toMatchObject({ allotmentCredits: 3000n, rolledOutCredits: 1500n });
  });

  it('overage already run up is covered by the increase, not billed', async () => {
    const orgId = await org(1000n, POSTPAID);
    await k.spend(orgId, new Date(), 1800);
    await k.close.changeTerms(orgId, { allotmentCredits: 1500n });
    const [closed] = await k.close.closeThrough(orgId, nextMonth);
    expect(closed.overageCredits).toBe(300n);
  });

  it('on a trial an increase grants nothing; the first payment grants the new allotment once (D1)', async () => {
    const orgId = await k.customerOrg();
    await k.policy.upsert(orgId, { billingMode: PREPAID, allotmentCredits: 1000n });
    const trialEnd = Date.now() + DAY;
    await k.send('customer.subscription.created', k.stripeSub(orgId, 'a', 'trialing', Date.now() - 13 * DAY, trialEnd, trialEnd));
    await k.close.changeTerms(orgId, { allotmentCredits: 3000n });
    expect(await allotments(orgId)).toEqual([]);
    expect(await granted(orgId)).toBe(500n);
    const start = Date.now(); // pays before the trial is over
    const paid = k.stripeSub(orgId, 'a', 'active', start, start + 30 * DAY, start);
    await k.send('invoice.paid', k.invoice(paid, start, start + 30 * DAY, 5000));
    await k.close.closeThrough(orgId);
    expect(await allotments(orgId)).toEqual([3000]);
  });

  it('a Stripe upgrade: neither the proration invoice nor a repeated one adds credits, and admin terms stay', async () => {
    const orgId = await k.customerOrg();
    await k.policy.upsert(orgId, { billingMode: PREPAID, allotmentCredits: 1000n });
    const sub = k.stripeSub(orgId, 'a', 'active', Date.now(), Date.now() + 30 * DAY);
    const pay = () => k.send('invoice.paid', k.invoice(sub, Date.now(), Date.now() + 30 * DAY, 5000));
    await pay();
    sub.items.data[0].price.id = 'price_deal'; // the same subscription goes on, at the price of the deal
    await k.catalog.setEnterpriseTerms(orgId, {
      billingMode: PREPAID,
      billingPeriod: CreditBillingPeriodENUM.MONTHLY,
      allotmentCredits: '3000',
      overageCapCredits: null,
      rolloverPercent: 0,
      thresholdPercents: [80],
      negotiatedOverageRateMicroCents: null,
      stripePriceId: 'price_deal',
    });
    await pay();
    await pay();
    expect(await allotments(orgId)).toEqual([2000, 1000]);
    expect((await k.policy.getForOrg(orgId)).allotmentCredits).toBe(3000n);
  });

  it('after a decrease the period still shows the credits it was granted', async () => {
    const orgId = await org();
    await k.close.changeTerms(orgId, { allotmentCredits: 400n });
    expect((await k.gate.creditVerdict(orgId)).allotmentCredits).toBe(1000n);
    await k.close.closeThrough(orgId, nextMonth);
    expect((await k.gate.creditVerdict(orgId, nextMonth)).allotmentCredits).toBe(400n);
  });
});
