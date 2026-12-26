import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { overageRunUp } from './overage.js';

describe('overageRunUp', () => {
  const t1 = new Date('2026-01-10T00:00:00.000Z');
  const t2 = new Date('2026-01-20T00:00:00.000Z');
  const t3 = new Date('2026-01-25T00:00:00.000Z');

  it('returns zero credits and null rate when billable is empty', () => {
    expect(overageRunUp([], [], { billingMode: BillingModeENUM.POSTPAID, overageCapCredits: null, negotiatedOverageRateMicroCents: 100n }, true)).toEqual({
      credits: 0n,
      rateMicroCents: null,
    });
  });

  it('counts all billable credits when postpaid with uncapped overage and paid', () => {
    const res = overageRunUp(
      [
        { at: t1, credits: 50n },
        { at: t2, credits: 75n },
      ],
      [],
      { billingMode: BillingModeENUM.POSTPAID, overageCapCredits: null, negotiatedOverageRateMicroCents: 250n },
      true,
    );
    expect(res).toEqual({ credits: 125n, rateMicroCents: 250n });
  });

  it('clamps overage to the cap under postpaid', () => {
    const res = overageRunUp(
      [
        { at: t1, credits: 60n },
        { at: t2, credits: 80n },
      ],
      [],
      { billingMode: BillingModeENUM.POSTPAID, overageCapCredits: 100n, negotiatedOverageRateMicroCents: 150n },
      true,
    );
    expect(res).toEqual({ credits: 100n, rateMicroCents: 150n });
  });

  it('returns zero when prepaid or unpaid with null cap', () => {
    expect(
      overageRunUp([{ at: t1, credits: 50n }], [], { billingMode: BillingModeENUM.PREPAID, overageCapCredits: null, negotiatedOverageRateMicroCents: 100n }, true),
    ).toEqual({ credits: 0n, rateMicroCents: null });

    expect(
      overageRunUp([{ at: t1, credits: 50n }], [], { billingMode: BillingModeENUM.POSTPAID, overageCapCredits: null, negotiatedOverageRateMicroCents: 100n }, false),
    ).toEqual({ credits: 0n, rateMicroCents: null });
  });

  it('respects historical limit changes and wasPaid flags per segment', () => {
    const res = overageRunUp(
      [
        { at: t1, credits: 40n }, // trial (unpaid) -> free even though now paid
        { at: t2, credits: 80n }, // paid postpaid with cap 50, rate 300
        { at: t3, credits: 20n }, // now prepaid -> ignored
      ],
      [
        { at: new Date('2026-01-15T00:00:00.000Z'), wasPaid: false, terms: null },
        {
          at: new Date('2026-01-22T00:00:00.000Z'),
          wasPaid: true,
          terms: { billingMode: BillingModeENUM.POSTPAID, overageCapCredits: 50n, negotiatedOverageRateMicroCents: 300n },
        },
      ],
      { billingMode: BillingModeENUM.PREPAID, overageCapCredits: 0n, negotiatedOverageRateMicroCents: null },
      true,
    );
    expect(res).toEqual({ credits: 50n, rateMicroCents: 300n });
  });

  it('uses room = allowance - credits when earlier segments already consumed part of cap', () => {
    const res = overageRunUp(
      [
        { at: t1, credits: 30n },
        { at: t2, credits: 40n },
        { at: t3, credits: 10n },
      ],
      [],
      { billingMode: BillingModeENUM.POSTPAID, overageCapCredits: 50n, negotiatedOverageRateMicroCents: 400n },
      true,
    );
    expect(res).toEqual({ credits: 50n, rateMicroCents: 400n });
  });
});
