import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { UpsertCreditPolicyInput } from './credit-policy.service.js';
import { creditKit, DAY, type CreditKit } from '../../../test/helpers/creditKit.js';
import { lockOrgCredits } from '../../credit/shared/period-ledger.js';
import { resolveBillingPeriod } from '../../shared/credit-period.helpers.js';

jest.setTimeout(180_000);

const { PREPAID, POSTPAID } = BillingModeENUM;
const { MONTHLY, QUARTERLY } = CreditBillingPeriodENUM;
const { ADJUSTMENT, TOP_UP } = CreditGrantSourceENUM;

let k: CreditKit;
beforeAll(async () => {
  k = await creditKit();
}, 120_000);
afterAll(async () => {
  await k?.ds.destroy();
});

const now = new Date();
const thisMonth = resolveBillingPeriod(MONTHLY, now);
const nextMonth = new Date(thisMonth.periodEnd.getTime() + DAY);
const remaining = async (orgId: string, at = new Date()): Promise<bigint> => (await k.gate.creditVerdict(orgId, at)).remainingCredits;
const reserve = async (orgId: string, credits: number, at = new Date()) => {
  const r = await k.reservations.reserve(orgId, String(credits * 1_000_000), at);
  return { configured: r.configured, canProceed: r.canProceed };
};
const pause = () => new Promise((r) => setTimeout(r, 5)); // the ledger tells spend and changes apart by the millisecond
const REFUSED = { configured: true, canProceed: false };
const UNLIMITED = { configured: false, canProceed: true };

async function prepaid(allotmentCredits = 1000n): Promise<string> {
  const orgId = await k.org();
  await k.policy.upsert(orgId, { allotmentCredits, billingMode: PREPAID });
  await k.close.closeThrough(orgId);
  return orgId;
}

describe('a clawback takes only credits that existed when it was made', () => {
  it.each<[string, Array<[CreditGrantSourceENUM, bigint]>, bigint]>([
    [
      'bought after the clawback: kept whole',
      [
        [ADJUSTMENT, -500n],
        [TOP_UP, 500n],
      ],
      1500n,
    ],
    [
      'bought before it: the top-up pays',
      [
        [TOP_UP, 500n],
        [ADJUSTMENT, -500n],
      ],
      1000n,
    ],
    [
      'between two purchases: the earlier one pays',
      [
        [TOP_UP, 300n],
        [ADJUSTMENT, -300n],
        [TOP_UP, 200n],
      ],
      1200n,
    ],
    [
      'larger than the earlier purchase: the rest comes from the plan',
      [
        [TOP_UP, 100n],
        [ADJUSTMENT, -400n],
        [TOP_UP, 200n],
      ],
      1200n,
    ],
  ])('%s', async (_name, steps, expected) => {
    const orgId = await prepaid();
    for (const [source, amountCredits] of steps) await k.grants.grant({ orgId, source, amountCredits });
    expect(await remaining(orgId, nextMonth)).toBe(expected);
    await k.close.closeThrough(orgId, nextMonth);
    expect(await remaining(orgId, nextMonth)).toBe(expected);
  });
});

describe('a clawback and an allotment that is granted later', () => {

  it('made while a purchase came in: takes from the purchase it counted', async () => {
    const orgId = await k.org();
    await k.grants.grant({ orgId, source: TOP_UP, amountCredits: 1n });
    const lock = k.ds.createQueryRunner();
    await lock.startTransaction();
    await lockOrgCredits(lock.manager, orgId);
    const purchase = k.grants.grant({ orgId, source: TOP_UP, amountCredits: 500n });
    await new Promise((r) => setTimeout(r, 150));
    const clawback = k.grants.grant({ orgId, source: ADJUSTMENT, amountCredits: -501n });
    await new Promise((r) => setTimeout(r, 150));
    await lock.commitTransaction();
    await lock.release();
    await Promise.all([purchase, clawback]);
    expect(await remaining(orgId)).toBe(0n);
    await k.close.closeThrough(orgId, nextMonth);
    expect(await remaining(orgId, nextMonth)).toBe(0n);
  });

  it('made while the grant of the allotment waits for it', async () => {
    const orgId = await k.org();
    await k.policy.upsert(orgId, { billingMode: PREPAID, allotmentCredits: 1000n, rolloverPercent: 100 });
    await k.grants.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 500n, expiresAt: new Date(Date.now() + 60 * 60_000) });
    const lock = k.ds.createQueryRunner();
    await lock.startTransaction();
    await lockOrgCredits(lock.manager, orgId);
    // Both transactions have begun when the lock comes free; the clawback was first in the queue.
    const clawback = k.grants.grant({ orgId, source: ADJUSTMENT, amountCredits: -500n });
    await new Promise((r) => setTimeout(r, 150));
    const granting = k.close.ensureAllotment(orgId, new Date());
    await new Promise((r) => setTimeout(r, 150));
    await lock.commitTransaction();
    await lock.release();
    await Promise.all([clawback, granting]);
    const [closed] = await k.close.closeThrough(orgId, nextMonth);
    expect(closed).toMatchObject({ allotmentCredits: 1000n, rolledOutCredits: 1000n });
  });
});

describe('an org stays metered whatever happens to its credits', () => {
  it('after everything was clawed back', async () => {
    const orgId = await prepaid();
    await k.grants.grant({ orgId, source: ADJUSTMENT, amountCredits: -1000n });
    expect(await reserve(orgId, 1)).toEqual(REFUSED);
  });

  it('after its last credits expired', async () => {
    const orgId = await k.org();
    await k.grants.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 10n, expiresAt: new Date(Date.now() - 1000) });
    expect(await reserve(orgId, 1)).toEqual(REFUSED);
  });

  it('after the allotment is set to 0: this period keeps its credits, the next has none', async () => {
    const orgId = await prepaid();
    await k.close.changeTerms(orgId, { allotmentCredits: 0n });
    expect(await reserve(orgId, 1000)).toEqual({ configured: true, canProceed: true });
    await k.close.closeThrough(orgId, nextMonth);
    expect(await reserve(orgId, 1, nextMonth)).toEqual(REFUSED);
  });

  it('an org that never had a plan, a trial or a grant is not limited', async () => {
    expect(await reserve(await k.org(), 1)).toEqual(UNLIMITED);
  });

  it('a daily cap alone does not make an org metered', async () => {
    const orgId = await k.org();
    await k.policy.upsert(orgId, { dailyCutoffCredits: 1n });
    expect(await reserve(orgId, 50)).toEqual(UNLIMITED);
  });
});

describe('the first minutes of a month', () => {
  const firstMinutes = new Date(thisMonth.periodEnd.getTime() + 20 * 60_000);

  it.each(['reserve', 'verdict'] as const)('the new allotment is there before the daily close has run: %s', async (via) => {
    const orgId = await prepaid();
    if (via === 'verdict') expect(await remaining(orgId, firstMinutes)).toBe(1000n);
    else expect(await reserve(orgId, 1000, firstMinutes)).toEqual({ configured: true, canProceed: true });
    expect(await reserve(orgId, 1001, firstMinutes)).toEqual(REFUSED);
    await k.close.closeThrough(orgId, firstMinutes);
    expect(await k.allotments(orgId)).toEqual([1000, 1000]);
  });

  it('new terms count at once, without waiting for the daily close', async () => {
    const orgId = await k.org();
    await k.close.changeTerms(orgId, { allotmentCredits: 1000n });
    expect(await reserve(orgId, 1000)).toEqual({ configured: true, canProceed: true });
    expect(await reserve(orgId, 1)).toEqual(REFUSED);
  });

  it('asking about a past period grants nothing', async () => {
    const orgId = await prepaid();
    await k.gate.creditVerdict(orgId, new Date(thisMonth.periodStart.getTime() - DAY));
    expect(await k.allotments(orgId)).toEqual([1000]);
  });
});

describe('a period switch does not lose overage', () => {
  const quarter = resolveBillingPeriod(QUARTERLY, now);
  const terms = { billingMode: POSTPAID, billingPeriod: QUARTERLY, allotmentCredits: 100n, overageCapCredits: 500n };

  it.each([
    ['above the allotment', 400, 300n],
    ['above allotment and cap', 900, 500n],
    ['within the allotment', 80, 0n],
  ])('quarterly to monthly, first month spent %s', async (_name, spent, overage) => {
    const orgId = await k.org();
    await k.policy.upsert(orgId, terms);
    await k.ds.query(`UPDATE org_credit_policy SET billing_terms_set_at = $2 WHERE org_id = $1`, [orgId, quarter.periodStart]);
    await k.close.closeThrough(orgId, quarter.periodStart);
    await k.spend(orgId, new Date(quarter.periodStart.getTime() + DAY), spent);
    await k.close.changeTerms(orgId, { billingPeriod: MONTHLY });
    const later = new Date(quarter.periodEnd.getTime() + DAY);
    const [first] = await k.close.closeThrough(orgId, later);
    expect(first.overageCredits).toBe(overage);
  });
});

describe('overage left behind by the old early close', () => {
  const july = { key: '2026-07', start: new Date('2026-07-01'), end: new Date('2026-08-01') };

  it.each([
    ['never invoiced: the whole overage is billed', 'PENDING', 30n],
    ['already invoiced: only the part above it is billed', 'INVOICED', 20n],
  ])('%s', async (_name, status, billed) => {
    const orgId = await k.org();
    await k.policy.upsert(orgId, { billingMode: POSTPAID, allotmentCredits: 100n, overageCapCredits: 500n });
    await k.ds.query(`UPDATE org_credit_policy SET billing_terms_set_at = '2026-07-01' WHERE org_id = $1`, [orgId]);
    await k.grants.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey: july.key, expiresAt: july.end, idempotencyKey: `allotment:${orgId}:${july.key}` });
    await k.ds.query(`INSERT INTO credit_overage (org_id, period_key, period_start, period_end, overage_credits, billing_mode, status) VALUES ($1, $2, $3, $4, 10, 'POSTPAID', $5)`, [orgId, july.key, july.start, july.end, status]);
    await k.spend(orgId, new Date('2026-07-10'), 130);
    await k.close.closeThrough(orgId, new Date('2026-08-01'));
    const rows: unknown = await k.ds.query(`SELECT overage_credits::int AS n, status, close_id IS NOT NULL AS closed FROM credit_overage WHERE org_id = $1 ORDER BY closed`, [orgId]);
    expect(rows).toEqual([
      { n: 10, status, closed: false },
      { n: Number(billed), status: 'PENDING', closed: true },
    ]);
  });
});

describe('billing terms never leave an org without any limit by accident', () => {
  type Setup = 'fresh' | 'cap 500' | 'top-up' | 'expired promo' | 'unmetered';
  async function orgWith(setup: Setup): Promise<string> {
    const orgId = await k.org();
    if (setup === 'cap 500') await k.policy.upsert(orgId, { billingMode: POSTPAID, overageCapCredits: 500n });
    if (setup === 'top-up') await k.grants.grant({ orgId, source: TOP_UP, amountCredits: 5n });
    if (setup === 'expired promo') await k.grants.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 5n, expiresAt: new Date(Date.now() - 1000) });
    if (setup === 'unmetered') await k.policy.setMetering(orgId, false, 'pilot', 'key-1');
    return orgId;
  }

  it.each<[Setup, UpsertCreditPolicyInput, boolean]>([
    ['fresh', { billingMode: POSTPAID }, true], // no cap: continues and is billed
    ['fresh', { rolloverPercent: 10 }, false],
    ['fresh', { allotmentCredits: 0n }, false],
    ['fresh', { allotmentCredits: 1000n }, true],
    ['fresh', { billingMode: POSTPAID, overageCapCredits: 500n }, true],
    ['fresh', { overageCapCredits: 500n }, false], // a cap means nothing to a prepaid org
    ['cap 500', { overageCapCredits: null }, true],
    ['cap 500', { overageCapCredits: 0n }, false],
    ['cap 500', { billingMode: PREPAID }, false],
    ['cap 500', { overageCapCredits: 1n }, true],
    ['cap 500', { billingMode: PREPAID, allotmentCredits: 10n }, true],
    ['top-up', { billingMode: PREPAID }, true],
    ['expired promo', { rolloverPercent: 10 }, true], // stopped already, and stays metered
    ['unmetered', { billingMode: PREPAID }, true],
  ])('%s org, %j: accepted = %s', async (setup, change, accepted) => {
    const orgId = await orgWith(setup);
    const before = await k.policy.getForOrg(orgId);
    const write = k.close.changeTerms(orgId, change);
    if (accepted) await expect(write).resolves.toMatchObject(change);
    else {
      await expect(write).rejects.toMatchObject({ status: 422 });
      expect(await k.policy.getForOrg(orgId)).toEqual(before);
    }
  });

  // A switch of the billing period waits, but mode and cap hold at once: the terms of both times must leave a limit.
  it.each<[string, UpsertCreditPolicyInput, UpsertCreditPolicyInput, boolean]>([
    ['prepaid with the switch, no monthly allotment', { billingMode: POSTPAID, overageCapCredits: null }, { billingMode: PREPAID, allotmentCredits: 1000n }, false],
    ['a cap of 0 with the switch, no monthly allotment', { billingMode: POSTPAID, overageCapCredits: 500n }, { overageCapCredits: 0n, allotmentCredits: 1000n }, false],
    ['prepaid with the switch, a monthly allotment', { billingMode: POSTPAID, allotmentCredits: 100n }, { billingMode: PREPAID, allotmentCredits: 1000n }, true],
    ['stopped already', { billingMode: PREPAID, allotmentCredits: 0n }, { allotmentCredits: 1000n }, true],
  ])('with a switch to quarterly: %s', async (_name, terms, change, accepted) => {
    const orgId = await k.org();
    await k.policy.upsert(orgId, terms);
    await k.close.closeThrough(orgId);
    const before = await k.policy.getForOrg(orgId);
    const write = k.close.changeTerms(orgId, { ...change, billingPeriod: QUARTERLY });
    if (accepted) await expect(write).resolves.toMatchObject(change);
    else {
      await expect(write).rejects.toMatchObject({ status: 422 });
      expect(await k.policy.getForOrg(orgId)).toEqual(before);
    }
  });

  it('while a switch waits, mode and cap still need a limit for the running period', async () => {
    const orgId = await k.org();
    await k.policy.upsert(orgId, { billingMode: POSTPAID, overageCapCredits: null });
    await k.close.changeTerms(orgId, { allotmentCredits: 1000n, billingPeriod: QUARTERLY });
    await expect(k.close.changeTerms(orgId, { billingMode: PREPAID })).rejects.toMatchObject({ status: 422 });
    expect(await reserve(orgId, 5)).toMatchObject({ canProceed: true });
    await k.grants.grant({ orgId, source: TOP_UP, amountCredits: 5n });
    await expect(k.close.changeTerms(orgId, { billingMode: PREPAID })).resolves.toMatchObject({ billingMode: PREPAID });
  });

  it('a new org has no running period: prepaid and quarterly at once', async () => {
    const orgId = await k.org();
    await expect(k.close.changeTerms(orgId, { billingMode: PREPAID, billingPeriod: QUARTERLY, allotmentCredits: 1000n })).resolves.toMatchObject({ prior: null });
  });

});

describe('lifting the limit is a deliberate, audited action', () => {
  const audit = (orgId: string) => k.ds.query(`SELECT metered, reason, changed_by FROM credit_metering_changes WHERE org_id = $1 ORDER BY changed_at`, [orgId]);

  it('stays lifted through later grants and terms, until it is put back', async () => {
    const orgId = await prepaid();
    expect(await k.policy.setMetering(orgId, false, 'pilot', 'key-1')).toBe(true);
    expect(await reserve(orgId, 5000)).toEqual(UNLIMITED);
    await k.grants.grant({ orgId, source: TOP_UP, amountCredits: 5n });
    await k.close.changeTerms(orgId, { allotmentCredits: 2000n });
    expect(await reserve(orgId, 5000)).toEqual(UNLIMITED);
    expect(await k.policy.setMetering(orgId, true, 'pilot over', 'key-2')).toBe(true);
    expect(await reserve(orgId, 5000)).toEqual(REFUSED);
    expect(await audit(orgId)).toEqual([
      { metered: false, reason: 'pilot', changed_by: 'key-1' },
      { metered: true, reason: 'pilot over', changed_by: 'key-2' },
    ]);
  });

  it('asking for the state it is in records nothing', async () => {
    const orgId = await prepaid();
    expect(await k.policy.setMetering(orgId, true, 'again', 'key-1')).toBe(false);
    expect(await audit(orgId)).toEqual([]);
  });

  it('what is spent meanwhile is neither drawn from credits nor billed', async () => {
    const orgId = await k.org();
    await k.policy.upsert(orgId, { billingMode: POSTPAID, allotmentCredits: 100n, overageCapCredits: 500n });
    await k.close.closeThrough(orgId);
    await k.policy.setMetering(orgId, false, 'pilot', 'key-1');
    await pause();
    await k.spend(orgId, new Date(), 400);
    await pause();
    await k.policy.setMetering(orgId, true, 'pilot over', 'key-1');
    await pause();
    expect(await remaining(orgId, await k.clock())).toBe(100n);
    await k.spend(orgId, new Date(), 130);
    const [closed] = await k.close.closeThrough(orgId, nextMonth);
    expect(closed).toMatchObject({ periodSpentCredits: 130n, overageCredits: 30n });
  });
});
