import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import type { UpsertCreditPolicyInput } from './credit-policy.service.js';
import { creditKit, DAY, type CreditKit } from '../../../test/helpers/creditKit.js';
import { resolveBillingPeriod } from '../../shared/credit-period.helpers.js';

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

const nextMonth = new Date(resolveBillingPeriod(MONTHLY, new Date()).periodEnd.getTime() + DAY);
const pause = () => new Promise((r) => setTimeout(r, 20)); // the database and this process each have a clock

type Step = number | UpsertCreditPolicyInput;
/** Runs an org with an allotment of 100 through edits and spending, closes the month, and returns what is billed. */
async function run(terms: UpsertCreditPolicyInput, steps: Step[]) {
  const orgId = await k.org();
  await k.close.changeTerms(orgId, { allotmentCredits: 100n, ...terms });
  for (const step of steps) {
    await pause();
    if (typeof step === 'number') await k.spend(orgId, new Date(), step);
    else await k.close.changeTerms(orgId, step);
  }
  const [closed] = await k.close.closeThrough(orgId, nextMonth);
  const rows = await k.ds.query<Array<{ credits: number; mode: string; rate: string | null }>>(`SELECT overage_credits::int AS credits, billing_mode AS mode, rate_micro_cents AS rate FROM credit_overage WHERE org_id = $1`, [orgId]);
  return { orgId, billed: Number(closed.overageCredits), rows };
}

describe('changing the overage limit in the middle of a period', () => {
  const uncapped = { billingMode: POSTPAID, overageCapCredits: null };
  const capped = { billingMode: POSTPAID, overageCapCredits: 500n };

  it.each<[string, UpsertCreditPolicyInput, Step[], number]>([
    ['postpaid to prepaid: what was run up is billed', uncapped, [400, { billingMode: PREPAID }], 300],
    ['and nothing after that', uncapped, [400, { billingMode: PREPAID }, 50], 300],
    ['with a cap: as far as the cap allowed', capped, [800, { billingMode: PREPAID }], 500],
    ['a lower cap: what was run up under the old one is billed', capped, [400, { overageCapCredits: 100n }, 50], 300],
    ['a lower cap not reached yet: holds from then on', capped, [150, { overageCapCredits: 100n }, 200], 100],
    ['lowered and raised again', capped, [400, { overageCapCredits: 100n }, 50, { overageCapCredits: 500n }, 100], 400],
    ['a higher cap', { ...capped, overageCapCredits: 100n }, [400, { overageCapCredits: 500n }, 100], 200],
    ['prepaid to postpaid: only what follows is billed', { billingMode: PREPAID }, [120, uncapped, 30], 30],
    ['prepaid and back', uncapped, [400, { billingMode: PREPAID }, 50, uncapped, 25], 325],
    ['a larger allotment in the same edit covers it first', uncapped, [400, { billingMode: PREPAID, allotmentCredits: 250n }], 150],
    ['together with a switch of the billing period that waits', uncapped, [400, { billingMode: PREPAID, billingPeriod: QUARTERLY }, 50], 300],
    ['an edit that leaves the limit alone', capped, [400, { rolloverPercent: 10 }, 100], 400],
  ])('%s', async (_name, terms, steps, billed) => {
    expect((await run(terms, steps)).billed).toBe(billed);
  });

  /** Spends 150, reserves 40, changes the terms, charges what was reserved, spends 10 more, and returns what is billed beyond the allotment of 100. */
  async function reservedBefore(terms: UpsertCreditPolicyInput, change: UpsertCreditPolicyInput, settle: (orgId: string, reservationId: string) => Promise<unknown>): Promise<number> {
    const orgId = await k.org();
    await k.close.changeTerms(orgId, { allotmentCredits: 100n, ...terms });
    await pause();
    await k.spend(orgId, new Date(), 150);
    const { reservationId } = await k.reservations.reserve(orgId, '40000000');
    await pause();
    await k.close.changeTerms(orgId, change);
    await pause();
    await settle(orgId, reservationId!);
    await k.spend(orgId, new Date(), 10);
    const [closed] = await k.close.closeThrough(orgId, nextMonth);
    expect(closed.periodSpentCredits).toBe(200n);
    return Number(closed.overageCredits);
  }
  const charged = (orgId: string, reservationId: string) => k.charge(orgId, 40, reservationId);

  it.each<[string, UpsertCreditPolicyInput, UpsertCreditPolicyInput, number]>([
    ['prepaid', uncapped, { billingMode: PREPAID }, 90],
    ['a lower cap', capped, { overageCapCredits: 20n }, 90],
  ])('credits reserved before %s are billed by the limit that held then (902-04)', async (_name, terms, change, billed) => {
    expect(await reservedBefore(terms, change, charged)).toBe(billed);
  });

  it('what was reserved before and is charged while the org is unmetered counts for nothing', async () => {
    const orgId = await k.org();
    await k.close.changeTerms(orgId, { allotmentCredits: 100n, ...uncapped });
    await pause();
    await k.spend(orgId, new Date(), 150);
    const { reservationId } = await k.reservations.reserve(orgId, '40000000');
    await pause();
    await k.policy.setMetering(orgId, false, 'pilot', 'key-1');
    await pause();
    await charged(orgId, reservationId!);
    const [closed] = await k.close.closeThrough(orgId, nextMonth);
    expect(closed).toMatchObject({ periodSpentCredits: 150n, overageCredits: 50n });
  });

  it.each<[string, (orgId: string, reservationId: string) => Promise<unknown>]>([
    ['a charge that names no reservation', (orgId) => k.charge(orgId, 40)],
    [
      'one whose reservation had run out',
      async (orgId, reservationId) => {
        await k.reservations.reconcileExpired(new Date(Date.now() + DAY));
        await charged(orgId, reservationId);
      },
    ],
  ])('%s is judged by when it was spent', async (_name, settle) => {
    expect(await reservedBefore(uncapped, { billingMode: PREPAID }, settle)).toBe(50);
  });

  it.each<[string, Step[], string]>([
    ['prepaid without a negotiated rate: the overage keeps the rate it was run up at', [400, { billingMode: PREPAID, negotiatedOverageRateMicroCents: null }], '700000'],
    ['a new rate alone, and nothing after it: the old rate', [400, { negotiatedOverageRateMicroCents: 800_000n }], '700000'],
    ['a new rate, and overage after it', [400, { negotiatedOverageRateMicroCents: 800_000n }, 50], '800000'],
  ])('%s', async (_name, steps, rate) => {
    const { rows } = await run({ ...uncapped, negotiatedOverageRateMicroCents: 700_000n }, steps);
    expect(rows).toMatchObject([{ mode: POSTPAID, rate }]); // the true-up only invoices postpaid rows
  });

  it('terms set for the first time change no limit, later ones do', async () => {
    const orgId = await k.org();
    const changes = () => k.ds.query<unknown[]>(`SELECT was_billing_mode AS mode FROM credit_limit_changes WHERE org_id = $1`, [orgId]);
    await k.policy.upsert(orgId, { dailyCutoffCredits: 1000n });
    await k.close.changeTerms(orgId, { ...uncapped, allotmentCredits: 100n });
    expect(await changes()).toEqual([]);
    await k.close.changeTerms(orgId, { billingMode: PREPAID });
    expect(await changes()).toEqual([{ mode: POSTPAID }]);
  });
});
