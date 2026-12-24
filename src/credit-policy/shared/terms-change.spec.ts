import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { planTermsChange, termsInForce, type BillingTerms, type TermsState } from './terms-change.js';

const { PREPAID, POSTPAID } = BillingModeENUM;
const { MONTHLY, QUARTERLY, ANNUALLY } = CreditBillingPeriodENUM;
const NOW = new Date('2026-02-10T12:00:00Z');
const terms = (over: Partial<BillingTerms> = {}): BillingTerms => ({ billingMode: PREPAID, billingPeriod: MONTHLY, allotmentCredits: 100n, overageCapCredits: null, rolloverPercent: 0, negotiatedOverageRateMicroCents: null, ...over });
const apply = (state: TermsState, change: Partial<BillingTerms>, now = NOW, started = true) => planTermsChange(state, change, now, started);

describe('a billing period switch waits until the running period ends (D32)', () => {
  it.each([
    [MONTHLY, QUARTERLY, '2026-02-10T12:00:00Z', '2026-04-01'], // February and March stay monthly: Q1 has been granted month by month
    [MONTHLY, QUARTERLY, '2026-03-31T23:59:59.999Z', '2026-04-01'],
    [MONTHLY, QUARTERLY, '2026-04-01T00:00:00Z', '2026-07-01'],
    [MONTHLY, ANNUALLY, '2026-02-10T12:00:00Z', '2027-01-01'],
    [QUARTERLY, ANNUALLY, '2026-12-31T12:00:00Z', '2027-01-01'],
    [QUARTERLY, MONTHLY, '2026-02-10T12:00:00Z', '2026-04-01'],
    [ANNUALLY, MONTHLY, '2026-02-10T12:00:00Z', '2027-01-01'],
    [ANNUALLY, QUARTERLY, '2026-02-10T12:00:00Z', '2027-01-01'],
  ])('%s to %s on %s: from %s', (from, to, at, start) => {
    const now = new Date(at);
    const next = apply({ ...terms({ billingPeriod: from }), prior: null }, { billingPeriod: to, allotmentCredits: 300n }, now);
    expect(next.prior?.until).toEqual(new Date(start));
    expect(termsInForce(next, now)).toMatchObject({ billingPeriod: from, allotmentCredits: 100n });
    expect(termsInForce(next, new Date(new Date(start).getTime() - 1))).toMatchObject({ billingPeriod: from, allotmentCredits: 100n });
    expect(termsInForce(next, new Date(start))).toMatchObject({ billingPeriod: to, allotmentCredits: 300n });
  });

  it('nothing to wait for before the first period has begun', () => {
    expect(apply({ ...terms(), prior: null }, { billingPeriod: QUARTERLY }, NOW, false).prior).toBeNull();
  });

  const pending = apply({ ...terms({ billingMode: POSTPAID, overageCapCredits: 50n }), prior: null }, { billingPeriod: QUARTERLY, allotmentCredits: 300n, overageCapCredits: 150n });

  it.each<[string, Partial<BillingTerms>, Partial<BillingTerms>, Partial<BillingTerms>]>([
    [
      'the same form saved again',
      { ...terms({ billingMode: POSTPAID }), billingPeriod: QUARTERLY, allotmentCredits: 300n, overageCapCredits: 150n },
      { allotmentCredits: 100n, overageCapCredits: 150n },
      { allotmentCredits: 300n, overageCapCredits: 150n },
    ],
    ['another allotment: that of the new period', { allotmentCredits: 400n }, { allotmentCredits: 100n }, { allotmentCredits: 400n }],
    ['a higher cap, at once (D41)', { overageCapCredits: 500n }, { allotmentCredits: 100n, overageCapCredits: 500n }, { overageCapCredits: 500n }],
    ['no cap, at once (D41)', { overageCapCredits: null }, { allotmentCredits: 100n, overageCapCredits: null }, { overageCapCredits: null }],
    ['a lower cap, at once', { overageCapCredits: 20n }, { overageCapCredits: 20n }, { overageCapCredits: 20n }],
    ['prepaid, at once', { billingMode: PREPAID }, { billingMode: PREPAID }, { billingMode: PREPAID }],
    ['rollover and rate wait', { rolloverPercent: 50, negotiatedOverageRateMicroCents: 7n }, { rolloverPercent: 0, negotiatedOverageRateMicroCents: null }, { rolloverPercent: 50, negotiatedOverageRateMicroCents: 7n }],
  ])('an edit while the switch is pending, %s', (_name, change, now, later) => {
    const next = apply(pending, change);
    expect(termsInForce(next, NOW)).toMatchObject({ billingPeriod: MONTHLY, ...now });
    expect(next).toMatchObject({ billingPeriod: QUARTERLY, ...later });
    expect(next.prior?.until).toEqual(new Date('2026-04-01'));
  });

  it('the overage limit saved with the switch holds at once, from prepaid as well (D41)', () => {
    const next = apply({ ...terms(), prior: null }, { billingPeriod: QUARTERLY, billingMode: POSTPAID, overageCapCredits: 70n });
    expect(termsInForce(next, NOW)).toMatchObject({ billingPeriod: MONTHLY, billingMode: POSTPAID, overageCapCredits: 70n });
  });

  it('a cap lowered by mistake can be raised again at once (D41)', () => {
    const next = apply(apply(pending, { overageCapCredits: 5n }), { overageCapCredits: 150n });
    expect(next).toEqual(pending);
  });

  it('switching back cancels it, and the allotment meant for the new period goes with it; the overage limit already held', () => {
    expect(apply(pending, { billingPeriod: MONTHLY })).toEqual({ ...terms({ billingMode: POSTPAID, overageCapCredits: 150n }), prior: null });
    expect(apply(pending, { billingPeriod: MONTHLY, allotmentCredits: 120n })).toMatchObject({ allotmentCredits: 120n, overageCapCredits: 150n, prior: null });
  });

  it('a change of mind to a third period waits for that one', () => {
    const next = apply(pending, { billingPeriod: ANNUALLY });
    expect(next.prior).toMatchObject({ until: new Date('2027-01-01'), terms: { billingPeriod: MONTHLY, allotmentCredits: 100n } });
  });

  it('once it took effect, a later edit starts from the new terms', () => {
    expect(apply(pending, { allotmentCredits: 900n }, new Date('2026-04-02'))).toMatchObject({ billingPeriod: QUARTERLY, allotmentCredits: 900n, prior: null });
  });
});
