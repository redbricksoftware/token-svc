import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import type { UpsertCreditPolicyInput } from './credit-policy.service.js';
import { creditKit, DAY, type CreditKit } from '../../../test/helpers/creditKit.js';
import { resolveBillingPeriod } from '../../shared/credit-period.helpers.js';

jest.setTimeout(180_000);

const { PREPAID, POSTPAID } = BillingModeENUM;
let k: CreditKit;
beforeAll(async () => {
  k = await creditKit();
}, 120_000);
afterAll(async () => {
  await k?.ds.destroy();
});

const nextMonth = new Date(resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date()).periodEnd.getTime() + DAY);
const reserve = async (orgId: string, credits: number, at = new Date()) => (await k.reservations.reserve(orgId, String(credits * 1_000_000), at)).canProceed;

/** D30: a postpaid org without a cap continues past its credits, and all of it is billed. */
describe('postpaid without an overage cap', () => {
  async function org(terms: UpsertCreditPolicyInput): Promise<string> {
    const orgId = await k.org();
    await k.policy.upsert(orgId, terms);
    await k.close.closeThrough(orgId);
    return orgId;
  }

  it.each<[string, UpsertCreditPolicyInput, boolean, bigint]>([
    ['no cap: continues, all of it billed', { billingMode: POSTPAID, allotmentCredits: 100n, overageCapCredits: null }, true, 300n],
    ['no cap and no allotment: everything is overage', { billingMode: POSTPAID, allotmentCredits: 0n, overageCapCredits: null }, true, 400n],
    ['a cap not reached yet', { billingMode: POSTPAID, allotmentCredits: 100n, overageCapCredits: 500n }, true, 300n],
    ['a cap stops it, and limits the bill', { billingMode: POSTPAID, allotmentCredits: 100n, overageCapCredits: 200n }, false, 200n],
    ['a cap of 0', { billingMode: POSTPAID, allotmentCredits: 100n, overageCapCredits: 0n }, false, 0n],
    ['prepaid: stopped, never billed', { billingMode: PREPAID, allotmentCredits: 100n, overageCapCredits: null }, false, 0n],
  ])('%s', async (_name, terms, continues, billed) => {
    const orgId = await org(terms);
    await k.spend(orgId, new Date(), 400);
    const verdict = await k.gate.creditVerdict(orgId);
    expect(verdict).toMatchObject({ configured: true, canProceed: continues, overageCapCredits: terms.billingMode === POSTPAID ? terms.overageCapCredits : null });
    expect(await reserve(orgId, 1)).toBe(continues);
    const [closed] = await k.close.closeThrough(orgId, nextMonth);
    expect(closed.overageCredits).toBe(billed);
  });

  it('daily and weekly caps still stop it', async () => {
    const orgId = await org({ billingMode: POSTPAID, allotmentCredits: 100n, dailyCutoffCredits: 150n });
    expect(await reserve(orgId, 150)).toBe(true);
    expect(await reserve(orgId, 1)).toBe(false);
  });

  it('top-ups go first, only the rest is overage', async () => {
    const orgId = await org({ billingMode: POSTPAID, allotmentCredits: 100n });
    await k.grants.grant({ orgId, source: CreditGrantSourceENUM.TOP_UP, amountCredits: 50n });
    await k.spend(orgId, new Date(), 400);
    const [closed] = await k.close.closeThrough(orgId, nextMonth);
    expect(closed.overageCredits).toBe(250n);
  });

  it.each([1000n, 0n])('a trial is stopped at its trial credits until the first payment, allotment %s', async (allotmentCredits) => {
    const orgId = await k.customerOrg();
    await k.policy.upsert(orgId, { billingMode: POSTPAID, allotmentCredits });
    const end = Date.now() + 5 * DAY;
    await k.send('customer.subscription.created', k.stripeSub(orgId, 'a', 'trialing', Date.now(), end, end));
    expect(await reserve(orgId, 500)).toBe(true);
    expect(await reserve(orgId, 1)).toBe(false);
    await k.spend(orgId, new Date(), 600);
    expect((await k.gate.creditVerdict(orgId)).canProceed).toBe(false);
    const [closed] = await k.close.closeThrough(orgId, nextMonth);
    expect(closed.overageCredits).toBe(0n);

    const paid = k.stripeSub(orgId, 'a', 'active', end, end + 30 * DAY, end);
    await k.send('invoice.paid', k.invoice(paid, end, end + 30 * DAY, 5000));
    expect(await reserve(orgId, 5000, nextMonth)).toBe(true);
  });
});

/** What the spend check allowed is what is billed, whatever became of the subscription by the time the month closes. */
describe('overage of a customer whose subscription changes before the month is closed', () => {
  type Step = number | 'trial used' | 'A paid' | 'A ends' | 'B on trial' | 'B paid';
  const pause = () => new Promise((r) => setTimeout(r, 20)); // the database and this process each have a clock

  it.each<[string, bigint, Step[], bigint]>([
    ['cancels and starts a second trial, which brings no credits', 100n, ['trial used', 'A paid', 400, 'A ends', 'B on trial'], 300n],
    ['what runs over during that trial is not billed', 100n, ['trial used', 'A paid', 400, 'A ends', 'B on trial', 50], 300n],
    ['and pays for it: billed again from then on', 100n, ['trial used', 'A paid', 400, 'A ends', 'B on trial', 50, 'B paid', 40], 340n],
    ['only cancels', 100n, ['A paid', 400, 'A ends'], 300n],
    ['had never had a trial: its credits cover the whole month', 100n, ['A paid', 400, 'A ends', 'B on trial'], 0n],
    ['ran over on its first trial, then pays', 0n, ['B on trial', 600, 'B paid', 30], 30n],
    ['had terms by hand before it opened a trial', 0n, ['trial used', 300, 'B on trial', 600], 300n],
  ])('%s', async (_name, allotmentCredits, steps, billed) => {
    const orgId = await k.customerOrg();
    const now = Date.now();
    await k.policy.upsert(orgId, { billingMode: POSTPAID, allotmentCredits });
    const a = k.stripeSub(orgId, 'a', 'active', now, now + 30 * DAY);
    const b = () => k.stripeSub(orgId, 'b', 'trialing', now + 1000, now + 14 * DAY, now + 14 * DAY);
    for (const step of steps) {
      await pause();
      if (step === 'trial used') await k.grants.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 500n, expiresAt: new Date(now - 60 * DAY), metadata: { trial: true } });
      if (typeof step === 'number') await k.spend(orgId, new Date(), step);
      if (step === 'A paid') await k.send('invoice.paid', k.invoice(a, now, now + 30 * DAY, 5000));
      if (step === 'A ends') await k.send('customer.subscription.deleted', { ...a, status: 'canceled' });
      if (step === 'B on trial') await k.send('customer.subscription.created', b());
      if (step === 'B paid') await k.send('invoice.paid', k.invoice(k.stripeSub(orgId, 'b', 'active', now + 1000, now + 30 * DAY, now), now, now + 30 * DAY, 5000));
    }
    const [closed] = await k.close.closeThrough(orgId, nextMonth);
    expect(closed.overageCredits).toBe(billed);
  });
});
