import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { CreditMeteringENUM } from './credit-metering.enum.js';
import { ledgerWindows, planCovers, settleWindow, spendSegments, type LedgerGrant, type LedgerState, type Settlement } from './period-ledger.js';

const d = (iso: string): Date => new Date(iso);
const { PLAN_ALLOTMENT, TOP_UP, ROLLOVER, ADJUSTMENT, PROMO } = CreditGrantSourceENUM;

let n = 0;
function g(id: string, source: CreditGrantSourceENUM, amount: number, over: Partial<LedgerGrant> = {}): LedgerGrant {
  n += 1;
  const grantedAt = over.grantedAt ?? new Date(Date.UTC(2026, 6, 1) + n);
  return { id, source, amountCredits: BigInt(amount), drawnCredits: 0n, grantedAt, grantedMicros: grantedAt.getTime() * 1000, expiresAt: null, periodKey: null, trial: false, ...over };
}
const julyPlan = (amount: number, over: Partial<LedgerGrant> = {}): LedgerGrant => g('plan', PLAN_ALLOTMENT, amount, { periodKey: '2026-07', expiresAt: d('2026-08-01'), ...over });

function state(over: Partial<LedgerState>): LedgerState {
  return { billingPeriod: CreditBillingPeriodENUM.MONTHLY, prior: null, termsSetAt: d('2026-01-01'), settledUntil: d('2026-07-01'), metering: CreditMeteringENUM.METERED, unmetered: [], limitChanges: [], grants: [], ...over };
}

const billable = (s: Settlement): number => s.billable.reduce((sum, b) => sum + Number(b.credits), 0);

const JULY = { periodKey: '2026-07', start: d('2026-07-01'), end: d('2026-08-01') };

/** Settles July with `spent` credits per segment and returns draws as plain numbers. */
function settle(grants: LedgerGrant[], spent: number[], termsSetAt: Date | null = d('2026-01-01')) {
  const ranges = spendSegments(state({ grants, termsSetAt }), JULY);
  expect(ranges).toHaveLength(spent.length); // the table row states one figure per segment
  const s = settleWindow(
    grants,
    ranges.map((r, i) => ({ ...r, spentMicro: BigInt(Math.round(spent[i] * 1_000_000)) })),
    termsSetAt,
  );
  return { draws: Object.fromEntries([...s.draws].map(([k, v]) => [k, Number(v)])), uncovered: Number(s.uncoveredCredits), billable: billable(s), covered: Number(s.coveredCredits) };
}

describe('settleWindow: draw-down order', () => {
  it.each<[string, () => LedgerGrant[], number[], Record<string, number>, number]>([
    ['nothing spent draws nothing', () => [julyPlan(100), g('top', TOP_UP, 50)], [0], {}, 0],
    ['plan credits go before a top-up', () => [g('top', TOP_UP, 50), julyPlan(100)], [100], { plan: 100 }, 0],
    ['the first credit past the plan comes from the top-up', () => [g('top', TOP_UP, 50), julyPlan(100)], [101], { plan: 100, top: 1 }, 0],
    ['exactly everything', () => [julyPlan(100), g('top', TOP_UP, 50)], [150], { plan: 100, top: 50 }, 0],
    ['one credit beyond everything is uncovered', () => [julyPlan(100), g('top', TOP_UP, 50)], [151], { plan: 100, top: 50 }, 1],
    ['a sub-credit remainder is not charged', () => [julyPlan(100)], [100.999999], { plan: 100 }, 0],
    ['earlier draws leave only the rest of a top-up', () => [julyPlan(100), g('top', TOP_UP, 50, { drawnCredits: 30n })], [130], { plan: 100, top: 20 }, 10],
    ['allotment before rollover when both expire together', () => [g('roll', ROLLOVER, 40, { periodKey: '2026-07', expiresAt: d('2026-08-01') }), julyPlan(100)], [110], { plan: 100, roll: 10 }, 0],
    ['a promo that expires later still goes before a top-up', () => [g('top', TOP_UP, 50), g('promo', PROMO, 20, { expiresAt: d('2026-12-01') }), julyPlan(100)], [115], { plan: 100, promo: 15 }, 0],
    ['oldest top-up first', () => [g('a', TOP_UP, 10), g('b', TOP_UP, 10)], [15], { a: 10, b: 5 }, 0],
    ['an expired grant covers nothing', () => [g('old', PROMO, 100, { expiresAt: d('2026-07-01') })], [10], {}, 10],
    ['a clawback comes out of never-expiring credits first', () => [julyPlan(100), g('top', TOP_UP, 50), g('claw', ADJUSTMENT, -30)], [120], { plan: 100, top: 50, claw: 30 }, 0],
    ['a clawback larger than what is left stops at zero', () => [julyPlan(10), g('claw', ADJUSTMENT, -30)], [0], { plan: 10, claw: 30 }, 0],
    ['a clawback already applied is not applied again', () => [julyPlan(100), g('claw', ADJUSTMENT, -30, { drawnCredits: 30n })], [100], { plan: 100 }, 0],
  ])('%s', (_name, grants, spent, draws, uncovered) => {
    expect(settle(grants(), spent)).toMatchObject({ draws, uncovered });
  });

  it.each<[string, number[], Record<string, number>, number]>([
    ['trial spend stays on the trial', [40, 100], { trial: 40, plan: 100 }, 0],
    ['unused trial credits do not outlive the trial', [40, 101], { trial: 40, plan: 100 }, 1],
    ['trial spend beyond the trial falls to the paid allotment', [60, 90], { trial: 50, plan: 100 }, 0],
  ])('a grant expiring part-way covers only spend from before its expiry: %s', (_name, spent, draws, uncovered) => {
    const trial = g('trial', PLAN_ALLOTMENT, 50, { expiresAt: d('2026-07-14'), trial: true });
    expect(settle([trial, julyPlan(100)], spent)).toMatchObject({ draws, uncovered });
  });

  it.each<[string, Date | null, number[], number]>([
    ['terms set before the period: all of it', d('2026-06-01'), [30], 20],
    ['terms set part-way: only what came after', d('2026-07-10'), [25, 5], 5],
    ['terms never set: none of it', null, [30], 0],
  ])('billable overage: %s', (_name, termsSetAt, spent, billable) => {
    expect(settle([julyPlan(10)], spent, termsSetAt)).toMatchObject({ uncovered: 20, billable });
  });
});

describe('ledgerWindows', () => {
  const keys = (s: LedgerState, at: string): string[] => ledgerWindows(s, d(at)).ended.map((w) => w.periodKey);

  it.each<[string, Partial<LedgerState>, string, string[]]>([
    ['last millisecond of the period: still open', {}, '2026-07-31T23:59:59.999Z', []],
    ['first instant after it: ended', {}, '2026-08-01T00:00:00.000Z', ['2026-07']],
    ['every missed period, oldest first', {}, '2026-10-02', ['2026-07', '2026-08', '2026-09']],
    ['closed periods are not listed again', { settledUntil: d('2026-10-01') }, '2026-10-02', []],
    ['quarterly', { billingPeriod: CreditBillingPeriodENUM.QUARTERLY }, '2026-10-01', ['2026-Q3']],
    ['annual', { billingPeriod: CreditBillingPeriodENUM.ANNUALLY, settledUntil: d('2026-01-01') }, '2027-01-01', ['2026']],
    ['an org with no credits or terms has no history', { settledUntil: null, termsSetAt: null }, '2026-10-02', []],
  ])('%s', (_name, over, at, expected) => {
    expect(keys(state(over), at)).toEqual(expected);
  });

  it('without a close the ledger starts when the org first had credits, not at the period start', () => {
    const { ended } = ledgerWindows(state({ settledUntil: null, termsSetAt: null, grants: [g('top', TOP_UP, 5, { grantedAt: d('2026-07-20') })] }), d('2026-08-05'));
    expect(ended).toEqual([{ periodKey: '2026-07', start: d('2026-07-20'), end: d('2026-08-01') }]);
  });

  it('after a switch from monthly to quarterly the open window starts where the last close ended', () => {
    const { ended, open } = ledgerWindows(state({ billingPeriod: CreditBillingPeriodENUM.QUARTERLY, settledUntil: d('2026-08-01') }), d('2026-08-15'));
    expect(ended).toEqual([]);
    expect(open).toEqual({ periodKey: '2026-Q3', start: d('2026-08-01'), end: d('2026-10-01') });
  });
});

describe('settleWindow: a clawback and the credits it may take', () => {
  const at = (day: number): Date => d(`2026-07-${String(day).padStart(2, '0')}`);
  const claw = (day: number, amount: number): LedgerGrant => g(`claw${day}`, ADJUSTMENT, -amount, { grantedAt: at(day) });
  const top = (day: number, amount: number, over: Partial<LedgerGrant> = {}): LedgerGrant => g(`top${day}`, TOP_UP, amount, { grantedAt: at(day), ...over });

  it.each<[string, LedgerGrant[], number[], Record<string, number>]>([
    ['bought after it: untouched', [julyPlan(100), claw(10, 50), top(11, 50)], [0], { plan: 50, claw10: 50 }],
    ['bought at the same instant: taken', [julyPlan(100), claw(10, 50), top(10, 50)], [0], { top10: 50, claw10: 50 }],
    ['bought a microsecond after it: untouched', [julyPlan(100), claw(10, 50), top(10, 50, { grantedMicros: at(10).getTime() * 1000 + 1 })], [0], { plan: 50, claw10: 50 }],
    ['newest of the earlier purchases first', [top(3, 30), top(5, 30), claw(10, 40), top(11, 99)], [0], { top5: 30, top3: 10, claw10: 40 }],
    ['two clawbacks, each from what was there', [top(3, 30), claw(4, 30), top(5, 30), claw(6, 10)], [0], { top3: 30, claw4: 30, top5: 10, claw6: 10 }],
    ['an allotment granted after it: untouched, though its period had begun', [g('trial', PROMO, 60, { grantedAt: at(1), expiresAt: at(14) }), claw(2, 60), julyPlan(100, { grantedAt: at(20) })], [0, 0], { trial: 60, claw2: 60 }],
    ['an allotment granted before it: taken when nothing else is left', [julyPlan(100), top(1, 20), claw(2, 60)], [0], { top1: 20, plan: 40, claw2: 60 }],
    ['credits that had expired by then are not taken', [g('promo', PROMO, 40, { grantedAt: at(1), expiresAt: at(5) }), top(2, 40), claw(10, 40)], [40, 0], { promo: 40, top2: 40, claw10: 40 }],
    ['nor when it is larger than what was still live', [g('promo', PROMO, 40, { grantedAt: at(1), expiresAt: at(5) }), top(2, 10), claw(10, 40)], [0, 0], { top2: 10, claw10: 40 }],
  ])('%s', (_name, grants, spent, draws) => {
    expect(settle(grants, spent).draws).toEqual(draws);
  });
});

describe('spend while unmetered', () => {
  const unmetered = (spans: LedgerState['unmetered'], spent: number[]) => {
    const grants = [julyPlan(100)];
    const ranges = spendSegments(state({ grants, unmetered: spans }), JULY);
    expect(ranges).toHaveLength(spent.length);
    const s = settleWindow(
      grants,
      ranges.map((r, i) => ({ ...r, spentMicro: BigInt(spent[i]) * 1_000_000n })),
      d('2026-01-01'),
    );
    return { plan: Number(s.draws.get('plan') ?? 0n), billable: billable(s), spent: Number(s.spentMicro / 1_000_000n) };
  };

  it.each<[string, LedgerState['unmetered'], number[], { plan: number; billable: number; spent: number }]>([
    ['never unmetered', [], [130], { plan: 100, billable: 30, spent: 130 }],
    ['lifted and put back: only the span between is free', [{ from: d('2026-07-10'), to: d('2026-07-20') }], [40, 500, 70], { plan: 100, billable: 10, spent: 110 }],
    ['still unmetered', [{ from: d('2026-07-10'), to: null }], [40, 500], { plan: 40, billable: 0, spent: 40 }],
    ['metered for the first time in the middle', [{ from: null, to: d('2026-07-10') }], [500, 40], { plan: 40, billable: 0, spent: 40 }],
    ['unmetered throughout', [{ from: d('2026-06-10'), to: null }], [500], { plan: 0, billable: 0, spent: 0 }],
  ])('%s', (_name, spans, spent, expected) => {
    expect(unmetered(spans, spent)).toEqual(expected);
  });
});

describe('the part of a window in which a charge counts from its reservation', () => {
  it('ends wherever something else than the overage limit changes', () => {
    const change = (iso: string) => ({ at: d(iso), wasPaid: false, terms: null });
    const ranges = spendSegments(state({ grants: [g('trial', PROMO, 60, { expiresAt: d('2026-07-10') })], limitChanges: [change('2026-07-05'), change('2026-07-20')], unmetered: [{ from: d('2026-07-25'), to: null }] }), JULY);
    const day = (at: Date) => at.toISOString().slice(5, 10);
    expect(ranges.map((r) => [day(r.start), day(r.end), day(r.within.start), day(r.within.end)])).toEqual([
      ['07-01', '07-05', '07-01', '07-10'],
      ['07-05', '07-10', '07-01', '07-10'],
      ['07-10', '07-20', '07-10', '07-25'],
      ['07-20', '07-25', '07-10', '07-25'],
      ['07-25', '08-01', '07-25', '08-01'],
    ]);
  });
});

describe('planCovers', () => {
  it.each<[string, LedgerGrant[], boolean]>([
    ['nothing granted', [], false],
    ["the period's own allotment", [julyPlan(100)], true],
    ['a quarterly allotment still running', [g('q', PLAN_ALLOTMENT, 100, { periodKey: '2026-Q3', expiresAt: d('2026-10-01') })], true],
    ['one that ended before', [g('p', PLAN_ALLOTMENT, 100, { periodKey: '2026-06', expiresAt: d('2026-07-01') })], false],
    ['one for later', [g('p', PLAN_ALLOTMENT, 100, { periodKey: '2026-08', expiresAt: d('2026-09-01') })], false],
    ['a trial', [g('t', PLAN_ALLOTMENT, 100, { trial: true })], false],
    ['a top-up', [g('t', TOP_UP, 100)], false],
  ])('%s', (_name, grants, expected) => {
    expect(planCovers(state({ grants }), JULY)).toBe(expected);
  });
});
