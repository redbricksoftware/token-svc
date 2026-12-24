import { CreditCapWindowENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditCapWindow.enum';
import { hasVelocityCaps, pickBoundWindow, resolveVelocityWindows } from './velocity-window.helpers.js';

/**
 * FLUX-UX-1 C1 — the pure core of the velocity-cap verdict. Both
 * CreditGateService.creditVerdict and CreditReservationService.reserve depend
 * on these three functions agreeing, so they are pinned here once rather than
 * re-asserted through each service's mocks.
 */
describe('resolveVelocityWindows', () => {
  it('DAY is the UTC calendar day containing `at`, half-open', () => {
    const { day } = resolveVelocityWindows(new Date('2026-08-02T17:45:31.250Z'));
    expect(day.start.toISOString()).toBe('2026-08-02T00:00:00.000Z');
    expect(day.end.toISOString()).toBe('2026-08-03T00:00:00.000Z');
  });

  it('WEEK is the ISO week starting Monday 00:00 UTC', () => {
    // 2026-08-02 is a Sunday — the ISO week it belongs to began Mon 2026-07-27.
    const { week } = resolveVelocityWindows(new Date('2026-08-02T17:45:31.250Z'));
    expect(week.start.getUTCDay()).toBe(1);
    expect(week.start.toISOString()).toBe('2026-07-27T00:00:00.000Z');
    expect(week.end.toISOString()).toBe('2026-08-03T00:00:00.000Z');
  });

  it('a Monday is the FIRST day of its own ISO week, not the last of the previous one', () => {
    // The (day.getUTCDay() + 6) % 7 rotation is the easy thing to get wrong:
    // a naive getUTCDay() would map Monday to 1 and roll the window back a day.
    const { week } = resolveVelocityWindows(new Date('2026-07-27T00:00:00.000Z'));
    expect(week.start.toISOString()).toBe('2026-07-27T00:00:00.000Z');
  });

  it('the instant before UTC midnight and the instant after fall in different DAY windows', () => {
    const before = resolveVelocityWindows(new Date('2026-08-02T23:59:59.999Z')).day;
    const after = resolveVelocityWindows(new Date('2026-08-03T00:00:00.000Z')).day;
    expect(before.start.toISOString()).not.toBe(after.start.toISOString());
    // Half-open: the boundary instant belongs to the LATER window only.
    expect(before.end.toISOString()).toBe(after.start.toISOString());
  });

  it('windows do not straddle a month boundary incorrectly', () => {
    const { day, week } = resolveVelocityWindows(new Date('2026-09-01T09:00:00.000Z'));
    expect(day.start.toISOString()).toBe('2026-09-01T00:00:00.000Z');
    // Tue 2026-09-01 -> its ISO week began Mon 2026-08-31, i.e. in the PREVIOUS
    // calendar month. A weekly cap is a rate limit, not a budget, so it is
    // correct for it to span the billing-period boundary.
    expect(week.start.toISOString()).toBe('2026-08-31T00:00:00.000Z');
  });
});

describe('hasVelocityCaps', () => {
  it('is false when neither cutoff is set — the short-circuit that keeps uncapped orgs on the old path', () => {
    expect(hasVelocityCaps({ dailyCutoffCredits: null, weeklyCutoffCredits: null })).toBe(false);
  });

  it('is true when only the daily cutoff is set', () => {
    expect(hasVelocityCaps({ dailyCutoffCredits: 10n, weeklyCutoffCredits: null })).toBe(true);
  });

  it('is true when only the weekly cutoff is set', () => {
    expect(hasVelocityCaps({ dailyCutoffCredits: null, weeklyCutoffCredits: 50n })).toBe(true);
  });

  it('is true for a ZERO cutoff — 0 is a real "spend nothing" cap, not an absent one', () => {
    expect(hasVelocityCaps({ dailyCutoffCredits: 0n, weeklyCutoffCredits: null })).toBe(true);
  });
});

describe('pickBoundWindow', () => {
  it('returns null when nothing is breached', () => {
    expect(pickBoundWindow({ day: false, week: false, period: false })).toBeNull();
  });

  it('names each window when it alone is breached', () => {
    expect(pickBoundWindow({ day: true, week: false, period: false })).toBe(CreditCapWindowENUM.DAY);
    expect(pickBoundWindow({ day: false, week: true, period: false })).toBe(CreditCapWindowENUM.WEEK);
    expect(pickBoundWindow({ day: false, week: false, period: true })).toBe(CreditCapWindowENUM.PERIOD);
  });

  it('prefers the NARROWEST breached window — the most specific answer, and the one that clears soonest', () => {
    expect(pickBoundWindow({ day: true, week: true, period: true })).toBe(CreditCapWindowENUM.DAY);
    expect(pickBoundWindow({ day: false, week: true, period: true })).toBe(CreditCapWindowENUM.WEEK);
  });
});
