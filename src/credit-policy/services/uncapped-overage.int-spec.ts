import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-sdk/types';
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

/** a postpaid org without a cap continues past its credits, and all of it is billed. */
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

});
