import type { EntityManager } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { periodKeyStart, resolveBillingPeriod, type BillingPeriodResolution } from '../../shared/credit-period.helpers.js';
import { floorToWholeCredits } from './credit.helpers.js';
import { CreditMeteringENUM } from './credit-metering.enum.js';

/**
 * The one definition of an org's credit balance, used by the spend check, the
 * atomic reserve, the clawback guard and the period close.
 *
 * A period's spend is drawn from the grants that count in it, in this order:
 * grants that expire, soonest first (plan allotment before rollover on a tie),
 * then grants that never expire, oldest first. So plan credits always go before
 * a top-up. Closing a period records those draws, and what a grant has left is
 * its amount minus its draws, so a top-up is spent once.
 *
 * - A grant with a period key counts from that period's start; one without, from
 *   the moment it was granted. Within a period every grant counts for the whole
 *   of it, except that a grant expiring part-way (a trial) only covers spend
 *   from before its expiry.
 * - A clawback (negative ADJUSTMENT) is taken out before spend, from the credits
 *   the org had when it was made: those that never expire, newest first, then the
 *   rest. An allotment granted later is not among them, though it counts from the
 *   start of its period. It never takes the balance below zero, and the close
 *   consumes it once.
 * - What an org spends while an admin has made it unmetered counts for nothing:
 *   it is not in the balance, not drawn from grants and not billed.
 * - Periods that ended but are not closed yet are settled in memory first, so
 *   nothing can be spent twice between a period's end and its close.
 */

export interface LedgerGrant {
  id: string;
  source: CreditGrantSourceENUM;
  amountCredits: bigint;
  /** Already taken by closed periods. */
  drawnCredits: bigint;
  grantedAt: Date;
  /** `grantedAt` in microseconds, as stored: a purchase can follow a clawback within one millisecond. */
  grantedMicros: number;
  expiresAt: Date | null;
  periodKey: string | null;
  trial: boolean;
}

/** Until `at` one of the two was different: whether the subscription was paid, or the terms. */
export interface LimitChange {
  at: Date;
  wasPaid: boolean | null;
  terms: OverageTerms | null;
}

export interface OverageTerms {
  billingMode: BillingModeENUM;
  overageCapCredits: bigint | null;
  negotiatedOverageRateMicroCents: bigint | null;
}

export interface LedgerState {
  billingPeriod: CreditBillingPeriodENUM;
  /** The billing period that still holds until a switch takes effect. */
  prior: { billingPeriod: CreditBillingPeriodENUM; until: Date } | null;
  /** When billing terms were first written; null when they never were. */
  termsSetAt: Date | null;
  /** End of the last closed period; null when nothing has been closed. */
  settledUntil: Date | null;
  metering: CreditMeteringENUM;
  /** When the org was deliberately unmetered. `from` null: since ever; `to` null: still. */
  unmetered: Array<{ from: Date | null; to: Date | null }>;
  /** What held until `at`, oldest first. */
  limitChanges: LimitChange[];
  grants: LedgerGrant[];
}

export interface LedgerWindow {
  periodKey: string;
  start: Date;
  end: Date;
}

export interface SpendRange {
  start: Date;
  end: Date;
  /** False while the org was unmetered: what was spent then does not count. */
  counts: boolean;
  /**
   * The part of the window, this range included, in which only the overage limit
   * changes. A charge of reserved credits is counted in the range of `within` in
   * which they were reserved, because the limit of that moment let them through.
   */
  within: { start: Date; end: Date };
}

export interface SpendSegment extends SpendRange {
  spentMicro: bigint;
}

export interface Settlement {
  spentMicro: bigint;
  /** Credits taken per grant id, clawbacks included. */
  draws: Map<string, bigint>;
  /** Credits still left per grant id, positive grants only. */
  left: Map<string, bigint>;
  /** Whole credits of spend that grants covered. */
  coveredCredits: bigint;
  /** Whole credits of spend that no grant covered. */
  uncoveredCredits: bigint;
  /** The part of `uncoveredCredits` spent once billing terms were in place, by the segment it was spent in. */
  billable: Array<{ at: Date; credits: bigint }>;
}

export interface PeriodBalance {
  periodStart: Date;
  periodEnd: Date;
  metering: CreditMeteringENUM;
  /** Plan credits granted for this period so far; 0 until its allotment is there. */
  allotmentCredits: bigint;
  /** Credits the period can draw on: what is left plus what it has already drawn. */
  grantedCredits: bigint;
  spentMicro: bigint;
  heldMicro: bigint;
}

const SOURCE_ORDER: Record<string, number> = { [CreditGrantSourceENUM.PLAN_ALLOTMENT]: 0, [CreditGrantSourceENUM.ROLLOVER]: 1 };

function effectiveAt(g: LedgerGrant): Date {
  return (g.periodKey ? periodKeyStart(g.periodKey) : null) ?? g.grantedAt;
}

function liveAt(g: LedgerGrant, at: Date): boolean {
  return g.expiresAt === null || g.expiresAt > at;
}

function inDrawOrder(a: LedgerGrant, b: LedgerGrant): number {
  const expiry = (g: LedgerGrant): number => g.expiresAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
  return expiry(a) - expiry(b) || (SOURCE_ORDER[a.source] ?? 2) - (SOURCE_ORDER[b.source] ?? 2) || a.grantedAt.getTime() - b.grantedAt.getTime() || (a.id < b.id ? -1 : 1);
}

/** Plan credits that were paid for, as opposed to a trial's. */
export function isPlanAllotment(g: LedgerGrant): boolean {
  return g.source === CreditGrantSourceENUM.PLAN_ALLOTMENT && g.amountCredits > 0n && !g.trial;
}

/** The window, cut wherever the set of usable grants, billability, metering or the overage limit changes. */
export function spendSegments(state: LedgerState, w: LedgerWindow, at: Date = w.end): SpendRange[] {
  const edgesOf = (cuts: Array<Date | null>): number[] => {
    const inside = cuts.filter((d): d is Date => d !== null && d > w.start && d < w.end && d <= at).map((d) => d.getTime());
    return [w.start.getTime(), ...[...new Set(inside)].sort((a, b) => a - b), w.end.getTime()];
  };
  const outer = [...state.grants.map((g) => g.expiresAt), state.termsSetAt, ...state.unmetered.flatMap((u) => [u.from, u.to])];
  const outerEdges = edgesOf(outer);
  const edges = edgesOf([...outer, ...state.limitChanges.map((c) => c.at)]);
  const within = (start: number): SpendRange['within'] => {
    const i = outerEdges.findLastIndex((e) => e <= start);
    return { start: new Date(outerEdges[i]), end: new Date(outerEdges[i + 1]) };
  };
  const counts = (start: number): boolean => !state.unmetered.some((u) => (u.from === null || u.from.getTime() <= start) && (u.to === null || start < u.to.getTime()));
  return edges.slice(1).map((end, i) => ({ start: new Date(edges[i]), end: new Date(end), counts: counts(edges[i]), within: within(edges[i]) }));
}

/** Draws one window's spend from `grants`. Pure: the caller decides what to persist. */
export function settleWindow(grants: LedgerGrant[], segments: SpendSegment[], termsSetAt: Date | null): Settlement {
  const live = grants.filter((g) => liveAt(g, segments[0].start));
  const order = live.filter((g) => g.amountCredits > 0n).sort(inDrawOrder);
  const left = new Map(order.map((g) => [g.id, g.amountCredits - g.drawnCredits]));
  const draws = new Map<string, bigint>();
  const take = (from: LedgerGrant[], wanted: bigint): bigint => {
    let missing = wanted;
    for (const g of from) {
      const available = left.get(g.id) ?? 0n;
      const n = available < missing ? available : missing;
      if (n <= 0n) continue;
      left.set(g.id, available - n);
      draws.set(g.id, (draws.get(g.id) ?? 0n) + n);
      missing -= n;
    }
    return missing;
  };

  const newestLastExpiry = [...order].reverse();
  const clawbacks = live.filter((g) => g.amountCredits < 0n && -g.amountCredits > g.drawnCredits).sort((a, b) => a.grantedMicros - b.grantedMicros);
  for (const c of clawbacks) {
    const debit = -c.amountCredits - c.drawnCredits;
    take(
      newestLastExpiry.filter((g) => g.grantedMicros <= c.grantedMicros && liveAt(g, c.grantedAt)),
      debit,
    );
    draws.set(c.id, debit);
  }

  let spentMicro = 0n;
  let uncoveredCredits = 0n;
  const billable: Settlement['billable'] = [];
  for (const s of segments) {
    if (!s.counts) continue;
    // Floor the running total, not each part, so sub-credit remainders carry forward.
    const before = floorToWholeCredits(spentMicro);
    spentMicro += s.spentMicro;
    const missing = take(
      order.filter((g) => liveAt(g, s.start)),
      floorToWholeCredits(spentMicro) - before,
    );
    uncoveredCredits += missing;
    if (missing > 0n && termsSetAt !== null && s.start >= termsSetAt) billable.push({ at: s.start, credits: missing });
  }
  return { spentMicro, draws, left, coveredCredits: floorToWholeCredits(spentMicro) - uncoveredCredits, uncoveredCredits, billable };
}

/** Grants that count when settling a window that has ended. */
export function grantsForEnded(grants: LedgerGrant[], w: LedgerWindow): LedgerGrant[] {
  return grants.filter((g) => effectiveAt(g) < w.end);
}

/** The billing period containing `at`. A switch takes effect where periods of both lengths begin, so none is cut. */
export function periodAt(state: Pick<LedgerState, 'billingPeriod' | 'prior'>, at: Date): BillingPeriodResolution {
  return resolveBillingPeriod(state.prior && at < state.prior.until ? state.prior.billingPeriod : state.billingPeriod, at);
}

/** Every ended window not closed yet, oldest first, and the open one containing `at`. */
export function ledgerWindows(state: LedgerState, at: Date): { ended: LedgerWindow[]; open: LedgerWindow; periodStart: Date } {
  const cur = periodAt(state, at);
  const starts = [...state.grants.map(effectiveAt), ...(state.termsSetAt ? [state.termsSetAt] : [])].map((d) => d.getTime());
  // Without a close, the ledger begins when the org first had credits or terms:
  // usage from before that was unmetered and must not eat the first grant.
  let start = state.settledUntil ?? (starts.length ? new Date(Math.min(...starts)) : cur.periodStart);
  const ended: LedgerWindow[] = [];
  while (start < cur.periodStart) {
    const p = periodAt(state, start);
    ended.push({ periodKey: p.periodKey, start, end: p.periodEnd });
    start = p.periodEnd;
  }
  return { ended, open: { periodKey: cur.periodKey, start: start < cur.periodEnd ? start : cur.periodStart, end: cur.periodEnd }, periodStart: cur.periodStart };
}

/** Whether a paid plan allotment, of this period or of a longer one still running, covers the window. */
export function planCovers(state: LedgerState, w: LedgerWindow): boolean {
  return state.grants.some((g) => isPlanAllotment(g) && effectiveAt(g) < w.end && liveAt(g, w.start));
}

/** Whether any grant is live at `at`, used up or not. */
export function hasLiveGrant(state: LedgerState, at: Date): boolean {
  return state.grants.some((g) => g.amountCredits > 0n && liveAt(g, at));
}

/** Plan credits granted so far for the period containing `at`. */
export function grantedAllotment(state: LedgerState, at: Date): bigint {
  const { periodKey } = periodAt(state, at);
  return state.grants.filter((g) => isPlanAllotment(g) && g.periodKey === periodKey).reduce((sum, g) => sum + g.amountCredits, 0n);
}

/** Records that credits limit this org from its first terms, trial or grant on. Never undoes an admin's decision. */
export async function startMetering(em: EntityManager, orgId: string): Promise<void> {
  await em.query(`INSERT INTO org_credit_policy (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [orgId]);
  await em.query(`UPDATE org_credit_policy SET metering = $2 WHERE org_id = $1 AND metering = $3`, [orgId, CreditMeteringENUM.METERED, CreditMeteringENUM.NONE]);
}

/** Serialises everything that spends, closes or claws back one org's credits. Held until the transaction ends. */
export async function lockOrgCredits(em: EntityManager, orgId: string): Promise<void> {
  await em.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, ['credit_reservation', orgId]);
}

interface GrantJson {
  id: string;
  source: CreditGrantSourceENUM;
  amount: string;
  drawn: string;
  granted: number;
  expires: number | null;
  key: string | null;
  trial: boolean;
}

/** Deliberate changes, oldest first, as the spans in which the org was unmetered. */
function unmeteredSpans(changes: Array<{ metered: boolean; at: number }>): LedgerState['unmetered'] {
  const spans: LedgerState['unmetered'] = [];
  for (const c of changes) {
    const open = spans.at(-1)?.to === null ? spans.at(-1) : undefined;
    if (!c.metered) spans.push({ from: new Date(c.at), to: null });
    else if (open) open.to = new Date(c.at);
    // Metered by hand with nothing before it: it was never metered until then.
    else if (spans.length === 0) spans.push({ from: null, to: new Date(c.at) });
  }
  return spans;
}

/** Grants, their draws, the metering state, past limits and the settled-until mark, read as ONE statement so a close cannot land between them. */
export async function loadLedgerState(em: EntityManager, orgId: string): Promise<LedgerState> {
  const rows: Array<{
    billing_period: CreditBillingPeriodENUM | null;
    prior_period: CreditBillingPeriodENUM | null;
    prior_until: Date | null;
    terms_set_at: Date | null;
    settled_until: Date | null;
    metering: CreditMeteringENUM | null;
    changes: Array<{ metered: boolean; at: number }> | null;
    limit_changes: Array<{ at: number; paid: boolean | null; mode: BillingModeENUM | null; cap: string | null; rate: string | null }> | null;
    grants: GrantJson[] | null;
  }> = await em.query(
    `SELECT (SELECT billing_period FROM org_credit_policy WHERE org_id = $1) AS billing_period,
            (SELECT prior_terms ->> 'billingPeriod' FROM org_credit_policy WHERE org_id = $1) AS prior_period,
            (SELECT prior_terms_until FROM org_credit_policy WHERE org_id = $1) AS prior_until,
            (SELECT billing_terms_set_at FROM org_credit_policy WHERE org_id = $1) AS terms_set_at,
            (SELECT MAX(period_end) FROM credit_period_closes WHERE org_id = $1) AS settled_until,
            (SELECT metering FROM org_credit_policy WHERE org_id = $1) AS metering,
            (SELECT json_agg(json_build_object('metered', c.metered, 'at', FLOOR(EXTRACT(EPOCH FROM c.changed_at) * 1000)) ORDER BY c.changed_at)
               FROM credit_metering_changes c WHERE c.org_id = $1) AS changes,
            (SELECT json_agg(json_build_object('at', FLOOR(EXTRACT(EPOCH FROM l.changed_at) * 1000), 'paid', l.was_paid, 'mode', l.was_billing_mode,
                'cap', l.was_overage_cap_credits::text, 'rate', l.was_overage_rate_micro_cents::text) ORDER BY l.changed_at)
               FROM credit_limit_changes l WHERE l.org_id = $1) AS limit_changes,
            (SELECT json_agg(json_build_object(
                'id', g.id, 'source', g.source, 'amount', g.amount_credits::text,
                'drawn', COALESCE(d.drawn, 0)::text,
                'granted', FLOOR(EXTRACT(EPOCH FROM g.granted_at) * 1000000), 'expires', FLOOR(EXTRACT(EPOCH FROM g.expires_at) * 1000),
                'key', g.period_key, 'trial', COALESCE(g.metadata ->> 'trial' = 'true', false)))
               FROM credit_grants g
               LEFT JOIN (SELECT grant_id, SUM(credits) AS drawn FROM credit_grant_draws WHERE grant_id IN (SELECT id FROM credit_grants WHERE org_id = $1) GROUP BY grant_id) d ON d.grant_id = g.id
               WHERE g.org_id = $1) AS grants`,
    [orgId],
  );
  const row = rows[0];
  return {
    billingPeriod: row?.billing_period ?? CreditBillingPeriodENUM.MONTHLY,
    prior: row?.prior_period && row.prior_until ? { billingPeriod: row.prior_period, until: row.prior_until } : null,
    termsSetAt: row?.terms_set_at ?? null,
    settledUntil: row?.settled_until ?? null,
    metering: row?.metering ?? CreditMeteringENUM.NONE,
    unmetered: unmeteredSpans(row?.changes ?? []),
    limitChanges: (row?.limit_changes ?? []).map((c) => ({
      at: new Date(c.at),
      wasPaid: c.paid,
      terms: c.mode && { billingMode: c.mode, overageCapCredits: c.cap === null ? null : BigInt(c.cap), negotiatedOverageRateMicroCents: c.rate === null ? null : BigInt(c.rate) },
    })),
    grants: (row?.grants ?? []).map((g) => ({
      id: g.id,
      source: g.source,
      amountCredits: BigInt(g.amount),
      drawnCredits: BigInt(g.drawn),
      grantedAt: new Date(Math.floor(g.granted / 1000)),
      grantedMicros: g.granted,
      expiresAt: g.expires === null ? null : new Date(g.expires),
      periodKey: g.key,
      trial: g.trial,
    })),
  };
}

/**
 * Spend per range plus the outstanding holds of the period starting at
 * `holdsPeriodStart`, in micro-credits, as ONE statement.
 *
 * One statement is the correctness property. `UsageService.record` commits the
 * usage event and the hold's held -> consumed flip together without taking the
 * org lock, and under READ COMMITTED every statement has its own snapshot. With
 * two statements a commit landing between them would leave that charge in
 * neither sum, and the gate would grant a hold over the cap.
 *
 * It runs under the org's lock, so each usage event is read once, however often the
 * limit changed: in the range it occurred in. Only one that was reserved before that
 * range began, which is rare, is looked up among the ranges. MATERIALIZED keeps
 * Postgres from repeating that for every range. So `ranges` must be in
 * order of time, not overlap, and cover each `within` without a gap.
 */
export async function readSpend(em: EntityManager, orgId: string, ranges: Array<Pick<SpendRange, 'start' | 'end' | 'within'>>, holdsPeriodStart: Date): Promise<{ spentMicro: bigint[]; heldMicro: bigint }> {
  const iso = (dates: Date[]): string[] => dates.map((d) => d.toISOString());
  const rows: Array<{ spent: string; held: string }> = await em.query(
    `WITH r AS (SELECT * FROM unnest($2::timestamptz[], $3::timestamptz[], $5::timestamptz[], $6::timestamptz[]) WITH ORDINALITY AS r(s, e, ws, we, ord)),
     charged AS MATERIALIZED (
       SELECT u.ord, SUM(u.micro) AS micro
       FROM r CROSS JOIN LATERAL (
         SELECT CASE WHEN admitted_at < r.s THEN width_bucket(GREATEST(admitted_at, r.ws), $2::timestamptz[]) ELSE r.ord END AS ord, credits_charged_micro AS micro
         FROM usage_events WHERE org_id = $1 AND occurred_at >= r.s AND occurred_at < r.e
       ) u
       GROUP BY u.ord
     )
     SELECT COALESCE((SELECT micro FROM charged WHERE charged.ord = r.ord), 0)::text AS spent,
     (SELECT COALESCE(SUM(amount_credits_micro), 0) FROM credit_reservations WHERE org_id = $1 AND status = 'held' AND period_start = $4)::text AS held
     FROM r
     ORDER BY r.ord`,
    [orgId, ...[ranges.map((r) => r.start), ranges.map((r) => r.end)].map(iso), holdsPeriodStart, ...[ranges.map((r) => r.within.start), ranges.map((r) => r.within.end)].map(iso)],
  );
  return { spentMicro: ranges.map((_, i) => BigInt(rows[i]?.spent ?? '0')), heldMicro: BigInt(rows[0]?.held ?? '0') };
}

/** The org's balance in the period containing `at`. Call it under {@link lockOrgCredits} when acting on the answer. */
export async function readPeriodBalance(em: EntityManager, orgId: string, at: Date): Promise<PeriodBalance> {
  const state = await loadLedgerState(em, orgId);
  const { ended, open, periodStart } = ledgerWindows(state, at);
  const plan = [...ended.map((w) => spendSegments(state, w)), spendSegments(state, open, at)];
  const { spentMicro, heldMicro } = await readSpend(em, orgId, plan.flat(), periodStart);

  let grants = state.grants;
  let next = 0;
  const withSpend = (ranges: SpendRange[]): SpendSegment[] => ranges.map((r) => ({ ...r, spentMicro: spentMicro[next++] }));
  ended.forEach((w, i) => {
    const { draws } = settleWindow(grantsForEnded(grants, w), withSpend(plan[i]), state.termsSetAt);
    grants = grants.map((g) => ({ ...g, drawnCredits: g.drawnCredits + (draws.get(g.id) ?? 0n) }));
  });

  const usable = grants.filter((g) => g.periodKey === null || effectiveAt(g) < open.end);
  const settled = settleWindow(usable, withSpend(plan[ended.length]), state.termsSetAt);
  const unused = usable.filter((g) => liveAt(g, at)).reduce((sum, g) => sum + (settled.left.get(g.id) ?? 0n), 0n);
  return { periodStart, periodEnd: open.end, metering: state.metering, allotmentCredits: grantedAllotment(state, at), grantedCredits: settled.coveredCredits + unused, spentMicro: settled.spentMicro, heldMicro };
}
