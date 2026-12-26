import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditCapWindowENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import { allotmentMissing, CreditPolicyService, overageAllowance, periodAllotment, ResolvedCreditPolicy } from './credit-policy.service.js';
import { termsInForce } from '../shared/terms-change.js';
import { PeriodCloseService } from './period-close.service.js';
import { CreditMeteringENUM } from '../../credit/shared/credit-metering.enum.js';
import { grantedAllotment, loadLedgerState, lockOrgCredits, readPeriodBalance } from '../../credit/shared/period-ledger.js';
import { floorToWholeCredits, MICRO_CREDITS_PER_CREDIT } from '../../credit/shared/credit.helpers.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import { CreditReserveBlockerENUM } from '../shared/credit-reserve-blocker.enum.js';
import { CreditOutagePolicyENUM } from '@redbricksoftware/token-svc-sdk/types';
import { hasVelocityCaps, normalizeCap, pickBoundWindow, resolveVelocityWindows, type VelocityCaps } from '../shared/velocity-window.helpers.js';
import { translateCreditDbError } from '../shared/creditDbError.helper.js';

/** TOK-BUG-002 — reconcileExpired() per-tick batch cap (mirrors budget's RECONCILE_EXPIRED_BATCH_SIZE). */
const RECONCILE_EXPIRED_BATCH_SIZE = 500;

/**
 * Absolute cap on how long a `held` reservation may sit WITHOUT A HEARTBEAT before
 * the reaper reclaims it — 15 minutes. Env-tunable via CREDIT_RESERVATION_MAX_HOLD_MS.
 * This bounds the blast radius of a caller-crash leak: without it, expiry defaulted
 * to periodEnd, so a leaked hold could lock the org's own capacity for up to a whole
 * billing period (a month/year).
 *
 * TOK-BUG-012: it is a cap on SILENCE, not on run duration. A run whose
 * admission→charge window legitimately exceeds it (LLM chains, large batches) keeps
 * its hold alive by calling extend(); the value only has to exceed the caller's
 * heartbeat period, not its worst-case runtime.
 */
const DEFAULT_MAX_HOLD_MS = 15 * 60 * 1000;

/**
 * Soft-expiry for a hold: the SOONER of the period boundary and an absolute
 * max-hold TTL. Keeping it ≤ periodEnd preserves the invariant that a hold never
 * outlives the period it gates; the TTL cap keeps a leaked hold from surviving the
 * rest of that period. Pure + exported so the min() derivation is unit-tested
 * directly. period_start keying is INDEPENDENT of this — expiry and period-scoping
 * are orthogonal.
 */
export function computeReservationExpiry(now: Date, periodEnd: Date, maxHoldMs: number): Date {
  const capped = new Date(now.getTime() + maxHoldMs);
  return capped.getTime() < periodEnd.getTime() ? capped : periodEnd;
}

/**
 * Upper bound on a single hold, in micro-credits: the largest value the
 * `credit_reservations.amount_credits_micro` bigint (int8) column can store,
 * 2^63 − 1. A `/^\d+$/` amount above this passes every earlier check — grammar,
 * positivity, even the effective-limit math (bigint arithmetic is unbounded) —
 * and then overflows int8 at INSERT, which Postgres answers with SQLSTATE 22003
 * ("value out of range"). That surfaced as a 500 from the very guard whose
 * stated job is to answer a caller mistake with a 400, so the bound is enforced
 * HERE, at the parse boundary, in the same breath as the grammar and positivity
 * checks — not left to the database to reject after the row is built.
 */
export const MAX_RESERVE_AMOUNT_MICRO = 9223372036854775807n; // int8 max = 2^63 − 1

/**
 * Parse + validate the requested hold size at the SERVICE boundary. Pure +
 * exported so the accepted grammar is unit-tested directly.
 *
 * `@IsNumberString({ no_symbols: true })` on ReserveCreditDto covers HTTP
 * callers; this covers the in-process ones (the int-spec today, any future
 * direct caller) that never pass through a validation pipe — and it is
 * deliberately stricter than a bare `BigInt()`, which is not a validator:
 *
 *  - `BigInt('')` is 0n, `BigInt(' 10 ')` is 10n, `BigInt('0x10')` is 16n —
 *    silent coercions that turn a malformed amount into a plausible hold.
 *  - `BigInt('1.5')` throws a raw SyntaxError, which surfaced as a 500 from the
 *    very guard whose stated purpose was to answer a caller mistake with a 400.
 *
 * ZERO is refused rather than granted as an empty hold. A zero-sized unit of
 * work does not exist, and granting it is not harmless: the row it inserts
 * consumes the (org, idempotencyKey) slot, so the caller's real retry under
 * that key comes back IDEMPOTENCY_MISMATCH and svc proceeds UNHELD — a zero
 * request would seed exactly the unheld spend the reservation exists to
 * prevent. Returning an in-band `canProceed:true, reservationId:null` no-op
 * instead was considered and rejected: it is quieter about a caller defect than
 * the negative-amount case already is, and this boundary already answers
 * malformed amounts with a 400.
 *
 * The UPPER bound ({@link MAX_RESERVE_AMOUNT_MICRO}) is answered the same way and
 * for the same reason: a value the amount_credits_micro int8 column cannot hold
 * is a caller mistake, and the guard promises to meet those with a 400, not a
 * 500 from a downstream 22003 overflow.
 */
export function parseReserveAmountMicro(amountCreditsMicro: string): bigint {
  // Plain decimal digits only — the same grammar the DTO's no_symbols rule
  // accepts, and the same one svc's own parseNonNegativeBigInt applies.
  if (!/^\d+$/.test(amountCreditsMicro)) {
    throw new BadRequestException('amountCreditsMicro must be a positive integer string of micro-credits');
  }
  const amountMicro = BigInt(amountCreditsMicro);
  if (amountMicro <= 0n) {
    throw new BadRequestException('amountCreditsMicro must be a positive integer string of micro-credits');
  }
  // Bound it BEFORE it can reach the int8 column and raise a 22003 → 500.
  if (amountMicro > MAX_RESERVE_AMOUNT_MICRO) {
    throw new BadRequestException(`amountCreditsMicro must not exceed ${MAX_RESERVE_AMOUNT_MICRO.toString()} micro-credits`);
  }
  return amountMicro;
}

/**
 * Reserve verdict — a SUPERSET of CreditVerdict (credit-gate.service.ts) plus the
 * reservation handle and the outstanding-hold sum, so svc's admission gate reads
 * one contract for both the read-only verdict and the atomic reservation.
 * Over-cap (or a billing block) is in-band: 200 + canProceed:false, never a 4xx.
 */
export interface CreditReserveResult {
  /** false = nothing to enforce (default policy, no grants, not billing-blocked) → canProceed:true, no hold. */
  configured: boolean;
  /** true = fits under the effective limit AND not billing-blocked (hold inserted). */
  canProceed: boolean;
  /** Non-null iff configured && canProceed; pass to /release on abort or /consume on charge. */
  reservationId: string | null;
  /** Why the refusal — see CreditReserveBlockerENUM. Null when canProceed. */
  blockedBy: CreditReserveBlockerENUM | null;
  billingMode: BillingModeENUM;
  allotmentCredits: bigint;
  grantedCredits: bigint;
  spentCredits: bigint;
  /** Outstanding held credits for the period (floor of the micro sum). */
  heldCredits: bigint;
  /** grantedCredits − spentCredits − heldCredits (may be negative under POSTPAID overage). */
  remainingCredits: bigint;
  overageCapCredits: bigint | null;
  effectiveLimitCredits: bigint;
  /**
   * FLUX-UX-1 C1: which spend window's cap bound a CREDITS refusal — DAY/WEEK
   * for a velocity cap, PERIOD for the billing-period limit. Null for every
   * other outcome, including the IDEMPOTENCY / STALE_PERIOD refusals, which
   * are not "out of credits" at all.
   */
  boundWindow: CreditCapWindowENUM | null;
}

export interface CreditReleaseResult {
  released: boolean;
  /** 'released' on the transition; 'noop' when already released/consumed/absent. */
  status: 'released' | 'noop';
}

export interface CreditConsumeResult {
  consumed: boolean;
  /**
   * 'consumed' on the transition; 'noop' when the hold was already
   * released/consumed or the id is unknown; 'expired' (TOK-BUG-012) when the
   * REAPER had already reclaimed it. The third value is load-bearing: the
   * capacity this run was holding was handed back and may already have been
   * re-reserved by another run, so svc must re-gate rather than treat the call
   * as a benign duplicate.
   */
  status: 'consumed' | 'expired' | 'noop';
  releasedDeltaMicro?: string;
}

export interface CreditExtendResult {
  extended: boolean;
  /** 'extended' on a successful heartbeat; 'expired' when the reaper got there first; 'noop' when already released/consumed or unknown. */
  status: 'extended' | 'expired' | 'noop';
  /** The new soft-expiry when extended; null otherwise. */
  expiresAt: Date | null;
}

export interface CreditLeaseResult extends CreditReserveResult {
  expiresAt: Date | null;
  leaseTtlMs: number;
  outagePolicy?: CreditOutagePolicyENUM;
}

export interface CreditRenewLeaseResult extends CreditLeaseResult {
  settledStatus: 'consumed' | 'expired' | 'noop';
  releasedDeltaMicro?: string;
}

/**
 * TOK-BUG-002: ATOMIC credit-side reservation primitive.
 *
 * CreditGateService.creditVerdict is a read-only advisory (check-then-act) with
 * NO hold, so two concurrent runs could both pass the credit check before either
 * recorded, collectively overshooting the PREPAID allotment — the one true
 * margin/revenue leak. This service closes it by taking an atomic hold, so it
 * lives right next to CreditGateService (the read-side advisory it backs) rather
 * than in CreditModule — CreditPolicyModule already imports everything it needs
 * (CreditPolicyService, the OrgSubscription repo), and depending on
 * CreditPolicyService from CreditModule would create a module cycle
 * (CreditPolicyModule already imports CreditModule).
 *
 * The budget side solves the same class by holding in a single conditional UPSERT
 * gated on the `usage_rollups` row lock — but the credit side has NO equivalent
 * accumulator row to lock (spend/allotment are SUMs over usage_events /
 * flow_compute_events / credit_grants). Copying budget's UPSERT verbatim would be
 * UNSOUND: with nothing to lock, a SUM-then-INSERT races. So reserve() serialises
 * concurrent reservers for one org with a per-org `pg_advisory_xact_lock`
 * (txn-scoped, auto-released on commit/rollback), re-sums the period ledger under
 * that lock, and inserts the `held` row. Because the lock is held until commit,
 * the next reserver blocks until the winner's hold is committed and then sees it —
 * the sum of granted holds can never exceed the effective limit.
 *
 * Amount is bigint MICRO-credits end-to-end (matches usage_events.credits_charged_micro)
 * so many sub-credit holds sum without rounding drift; the returned verdict fields
 * are whole credits (floor), matching CreditVerdict.
 */
@Injectable()
export class CreditReservationService {
  private readonly logger = new Logger(CreditReservationService.name);

  /**
   * One boot, one TTL — read at construction, not per call.
   *
   * Re-reading process.env on every reserve()/extend() meant a misconfigured
   * value wrote a stderr warning on every single reservation and heartbeat, and
   * a mid-process env mutation could give two holds of the SAME run different
   * expiries. Matches CreditReservationReaperScheduler, which parses its own
   * sibling interval once, and credit.helpers' memoized "one boot, one rate".
   *
   * Deliberately `parsePositiveIntEnv` (warn once at boot + fall back) rather
   * than a throw: unlike the credit RATE — where a silent fallback is invisible
   * mispricing — this is a leak backstop whose 15-minute default is what
   * production already runs on, and extend() keeps live holds alive under any
   * value. Crashing the billing service over a typo'd backstop is the worse
   * failure.
   */
  private readonly maxHoldMs = parsePositiveIntEnv('CREDIT_RESERVATION_MAX_HOLD_MS', DEFAULT_MAX_HOLD_MS);

  constructor(
    private readonly ds: DataSource,
    @InjectRepository(CreditReservation) private readonly resRepo: Repository<CreditReservation>,
    private readonly policy: CreditPolicyService,
    private readonly periodClose: PeriodCloseService,
  ) {}

  /**
   * RES-TOK-3: thin wrapper around {@link reserveInner} so an infra-class DB
   * failure anywhere in the read/transaction path (getForOrg, the ledger
   * reads, the advisory-lock transaction itself, or the 23505
   * replay re-read) surfaces as a distinct 503 CREDIT_CHECK_UNAVAILABLE
   * rather than an opaque 500 — see creditDbError.helper.ts. The
   * amount-parsing 400 (parseReserveAmountMicro) and the narrow
   * org_subscriptions fail-open (readSubscription, which catches its own
   * errors of ANY kind and never rethrows) are both untouched: the former is
   * an HttpException translateCreditDbError passes through unchanged, the
   * latter never reaches this catch at all.
   */
  /**
   * Resolves the effective credit pool org id for `orgId` (returns `orgId` itself
   * for `ISOLATED` orgs or the nearest `ISOLATED` ancestor for `SHARED_WITH_PARENT`).
   */
  async resolveCreditPoolOrgId(orgId: string): Promise<string> {
    if (typeof this.ds.query !== 'function') return orgId;
    try {
      const rows = (await this.ds.query(
        `SELECT credit_pool_org_id FROM organizations WHERE id = $1`,
        [orgId],
      )) as Array<{ credit_pool_org_id?: string }> | undefined;
      if (Array.isArray(rows) && rows[0]?.credit_pool_org_id) {
        return rows[0].credit_pool_org_id;
      }
    } catch {
      return orgId;
    }
    return orgId;
  }

  /**
   * Allocates a short-lived local credit lease backed by an atomic CreditReservation hold.
   */
  async acquireLease(
    orgId: string,
    amountCreditsMicro: string,
    opts?: { ttlMs?: number; idempotencyKey?: string; at?: Date },
  ): Promise<CreditLeaseResult> {
    const at = opts?.at ?? new Date();
    const poolOrgId = await this.resolveCreditPoolOrgId(orgId);
    const ttlMs = Math.max(1_000, Math.min(opts?.ttlMs ?? 60_000, this.maxHoldMs));
    const result = await this.reserve(poolOrgId, amountCreditsMicro, at, opts?.idempotencyKey);
    const policy = await this.policy.getForOrg(poolOrgId);
    let expiresAt: Date | null = null;
    if (result.canProceed && result.reservationId) {
      const extended = await this.extend(poolOrgId, result.reservationId, at, ttlMs);
      expiresAt = extended.expiresAt;
    }
    return {
      ...result,
      expiresAt,
      leaseTtlMs: ttlMs,
      outagePolicy: policy.outagePolicy ?? CreditOutagePolicyENUM.FAIL_CLOSED,
    };
  }

  /**
   * Atomically settles actual spend from an existing lease and acquires a fresh lease chunk.
   */
  async renewLease(
    orgId: string,
    leaseId: string,
    opts: { spentCreditsMicro: string; nextAmountCreditsMicro?: string; ttlMs?: number; at?: Date },
  ): Promise<CreditRenewLeaseResult> {
    const at = opts.at ?? new Date();
    const poolOrgId = await this.resolveCreditPoolOrgId(orgId);
    const ttlMs = Math.max(1_000, Math.min(opts.ttlMs ?? 60_000, this.maxHoldMs));
    const existing = await this.resRepo.findOne({ where: { id: leaseId, orgId: poolOrgId } });
    const nextAmount = opts.nextAmountCreditsMicro ?? existing?.amountCreditsMicro?.toString() ?? '0';
    const consumed = await this.consume(poolOrgId, leaseId, opts.spentCreditsMicro);
    if (nextAmount === '0') {
      const policy = await this.policy.getForOrg(poolOrgId);
      return {
        ...this.deriveVerdict(policy, 0n, 0n, 0n, {
          configured: false,
          canProceed: true,
          blockedBy: null,
          reservationId: null,
        }),
        expiresAt: null,
        leaseTtlMs: ttlMs,
        outagePolicy: policy.outagePolicy ?? CreditOutagePolicyENUM.FAIL_CLOSED,
        settledStatus: consumed.status,
        releasedDeltaMicro: consumed.releasedDeltaMicro,
      };
    }
    const nextLease = await this.acquireLease(orgId, nextAmount, { ttlMs, at });
    return {
      ...nextLease,
      settledStatus: consumed.status,
      releasedDeltaMicro: consumed.releasedDeltaMicro,
    };
  }

  async reserve(orgId: string, amountCreditsMicro: string, at: Date = new Date(), idempotencyKey?: string): Promise<CreditReserveResult> {
    try {
      return await this.reserveInner(orgId, amountCreditsMicro, at, idempotencyKey);
    } catch (err) {
      translateCreditDbError(err, this.logger, 'reservation.reserve');
    }
  }

  private async reserveInner(orgId: string, amountCreditsMicro: string, at: Date, idempotencyKey?: string): Promise<CreditReserveResult> {
    // Defence-in-depth for direct service callers, ahead of any DB work.
    const amountMicro = parseReserveAmountMicro(amountCreditsMicro);
    const effectiveOrgId = await this.resolveCreditPoolOrgId(orgId);

    const terms = termsInForce(await this.policy.getForOrg(effectiveOrgId), at);
    const allowance = overageAllowance(terms, true);

    const state = await loadLedgerState(this.ds.manager, effectiveOrgId);
    const configured = state.metering === CreditMeteringENUM.METERED;
    if (allotmentMissing(terms, { metering: state.metering, allotmentCredits: grantedAllotment(state, at) })) {
      await this.periodClose.ensureAllotment(effectiveOrgId, at);
    }
    if (!configured) {
      return this.deriveVerdict(terms, 0n, 0n, 0n, { configured: false, canProceed: true, blockedBy: null, reservationId: null });
    }

    // If this org draws from a parent's shared pool, enforce its own optional sub-cap first.
    if (effectiveOrgId !== orgId) {
      const childPolicy = await this.policy.getForOrg(orgId);
      const { day, week } = resolveVelocityWindows(at);
      const childDayCap = normalizeCap(childPolicy.dailyCutoffCredits);
      const childWeekCap = normalizeCap(childPolicy.weeklyCutoffCredits);
      if (childDayCap !== null || childWeekCap !== null) {
        const dayHit =
          childDayCap !== null &&
          (await this.windowUsedMicro(this.ds.manager, orgId, day.start, day.end)) + amountMicro >
            childDayCap * MICRO_CREDITS_PER_CREDIT;
        const weekHit =
          childWeekCap !== null &&
          (await this.windowUsedMicro(this.ds.manager, orgId, week.start, week.end)) + amountMicro >
            childWeekCap * MICRO_CREDITS_PER_CREDIT;
        if (dayHit || weekHit) {
          return this.deriveVerdict(childPolicy, 0n, 0n, 0n, {
            configured: true,
            canProceed: false,
            blockedBy: CreditReserveBlockerENUM.CREDITS,
            reservationId: null,
            boundWindow: pickBoundWindow({ day: dayHit, week: weekHit, period: false }),
          });
        }
      }
    }

    orgId = effectiveOrgId;

    return (
      this.ds
        // READ COMMITTED is not the ambient default everywhere — a deployment with
        // default_transaction_isolation=repeatable read would silently reintroduce
        // the overshoot leak this primitive exists to close. readSpend's
        // invariant relies on each ledger read taking its OWN snapshot so the
        // winner's just-committed hold is visible to the next reserver; REPEATABLE
        // READ pins the snapshot at the txn's first statement (the advisory-lock
        // acquire) and would hide it. Pin the level explicitly rather than trust
        // the server default. See readSpend's doc for the full argument.
        .transaction('READ COMMITTED', async (em) => {
          // Serialise concurrent reservers for THIS org. Txn-scoped: released on
          // commit/rollback. A dedicated (namespace, org) key pair keeps this lock
          // space distinct from any other advisory-lock user. This is the load-bearing
          // serialisation — the credit side has no rollup row to lock like the budget side.
          // The period close and clawbacks take the same lock.
          await lockOrgCredits(em, orgId);
          const balance = await readPeriodBalance(em, orgId, at);
          const { periodStart, periodEnd, grantedCredits, spentMicro, heldMicro } = balance;
          const policy = { ...terms, allotmentCredits: periodAllotment(terms, balance) };

          // Idempotent replay — under the lock, a retried (org, key) returns the
          // original. Deliberately AHEAD of the billing-block cutoff below: see
          // replayVerdict's "billing state is not re-gated on replay".
          if (idempotencyKey) {
            const existing = await em.getRepository(CreditReservation).findOne({ where: { orgId, idempotencyKey } });
            if (existing) {
              return this.replayVerdict(policy, grantedCredits, spentMicro, heldMicro, existing, amountMicro, periodStart);
            }
          }

          const windows = hasVelocityCaps(policy) ? await this.evaluateVelocityWindows(em, orgId, policy, at, amountMicro) : { day: false, week: false };
          const periodBreached = allowance !== null && spentMicro + heldMicro + amountMicro > (grantedCredits + allowance) * MICRO_CREDITS_PER_CREDIT;

          // Over any applicable limit → in-band refusal, no hold inserted.
          if (periodBreached || windows.day || windows.week) {
            return this.deriveVerdict(policy, grantedCredits, spentMicro, heldMicro, {
              configured: true,
              canProceed: false,
              blockedBy: CreditReserveBlockerENUM.CREDITS,
              reservationId: null,
              boundWindow: pickBoundWindow({ day: windows.day, week: windows.week, period: periodBreached }),
            });
          }

          // Fits → insert the held row. Soft expiry = min(periodEnd, now + max-hold TTL)
          // so a leaked hold (caller crashed between reserve and consume/release) is
          // reclaimed within minutes by the reaper instead of locking the org's own
          // capacity for the rest of the billing period. A still-running owner pushes
          // this out with extend() (TOK-BUG-012) so the reaper never reclaims a LIVE hold.
          const reservation = await em.getRepository(CreditReservation).save(
            em.getRepository(CreditReservation).create({
              orgId,
              amountCreditsMicro: amountMicro,
              status: 'held',
              idempotencyKey: idempotencyKey ?? null,
              periodStart,
              periodEnd,
              expiresAt: computeReservationExpiry(at, periodEnd, this.maxHoldMs),
            }),
          );
          // Reflect the just-inserted hold in the returned remaining.
          return this.deriveVerdict(policy, grantedCredits, spentMicro, heldMicro + amountMicro, { configured: true, canProceed: true, blockedBy: null, reservationId: reservation.id });
        })
        .catch(async (err) => {
          // Defence-in-depth: the advisory lock already serialises same-org reservers,
          // so two same-key inserts cannot both land — but if the partial unique index
          // credit_reservations_idem_idx (org_id, idempotency_key) ever fires (23505),
          // re-read the committed winner and return its verdict rather than a 500
          // (mirrors BudgetReservationService.reserve / UsageService.record).
          const pgCode = (err as Record<string, unknown>)?.code;
          if (idempotencyKey && pgCode === '23505') {
            const committed = await this.resRepo.findOne({ where: { orgId, idempotencyKey } });
            if (committed) {
              const { periodStart, grantedCredits, spentMicro, heldMicro } = await readPeriodBalance(this.ds.manager, orgId, at);
              // Same validation as the in-lock replay branch — a losing racer must
              // not be handed a hold that covers a different amount or period just
              // because it arrived via the unique-violation path.
              return this.replayVerdict(terms, grantedCredits, spentMicro, heldMicro, committed, amountMicro, periodStart);
            }
          }
          throw err;
        })
    );
  }

  /**
   * TOK-BUG-041 — the verdict for a reserve that matched an existing
   * (org, idempotencyKey) row, whether found under the advisory lock or re-read
   * after a 23505.
   *
   * Returning canProceed:true for any still-`held` row (the previous behaviour)
   * was wrong in two ways, both of which hand the caller a hold that does not
   * cover what it is about to spend:
   *
   *  - AMOUNT: a retry that re-estimates (svc reserves 1 credit, times out,
   *    retries at 5 under the same key) was granted against a 1-credit hold —
   *    the delta was never held, so the cap it is supposed to enforce is not.
   *  - PERIOD: a hold that survived into the next billing period (reaper down)
   *    keys on the OLD period_start, so it contributes nothing to this period's
   *    heldMicro; replaying it as live re-authorises spend nothing is holding.
   *
   * Period is checked before amount: a hold from another period gates nothing
   * here regardless of its size, so that is the more fundamental mismatch.
   *
   * BILLING STATE IS NOT RE-GATED ON REPLAY, and that is a decision, not an
   * oversight — the replay branch runs BEFORE reserve()'s billing cutoff, so an
   * org SUSPENDED between the original grant and the retry still gets its
   * original verdict back. Three reasons, in order of weight:
   *
   *  - Refusing would ORPHAN THE HOLD. Every replayVerdict refusal returns
   *    `reservationId:null`, so the caller is handed no id to release; the
   *    original hold then sits `held` until the reaper reclaims it, shrinking
   *    the org's own capacity for nothing.
   *  - The unit of work was ALREADY ADMITTED. A replay re-answers a question
   *    answered before the suspension; it authorises no new spend, because the
   *    amount and period must match the existing hold exactly (above) and a
   *    fresh key is fully gated. The blast radius is one already-granted hold.
   *  - Idempotency means same key, same answer. A retry that flips verdict on
   *    invisible state is not idempotent, and svc cannot distinguish it from a
   *    genuine refusal.
   *
   * The same exemption covers the non-`held` arm: a settled key answers
   * IDEMPOTENCY_REPLAYED regardless of billing state, which svc treats as
   * "this work already had its reservation" and proceeds unheld.
   *
   * Pinned by tests on both arms — change this only deliberately.
   */
  private replayVerdict(policy: ResolvedCreditPolicy, grantedCredits: bigint, spentMicro: bigint, heldMicro: bigint, existing: CreditReservation, amountMicro: bigint, periodStart: Date): CreditReserveResult {
    const refuse = (blockedBy: CreditReserveBlockerENUM): CreditReserveResult => this.deriveVerdict(policy, grantedCredits, spentMicro, heldMicro, { configured: true, canProceed: false, blockedBy, reservationId: null });

    // The key was already spent (released / consumed / reaper-expired). The
    // caller's earlier terminal call is authoritative; it must reserve under a
    // NEW key. Labelling this 'CREDITS' told svc it was out of credits.
    if (existing.status !== 'held') return refuse(CreditReserveBlockerENUM.IDEMPOTENCY_REPLAYED);
    if (existing.periodStart.getTime() !== periodStart.getTime()) return refuse(CreditReserveBlockerENUM.STALE_PERIOD);
    if (existing.amountCreditsMicro !== amountMicro) return refuse(CreditReserveBlockerENUM.IDEMPOTENCY_MISMATCH);

    return this.deriveVerdict(policy, grantedCredits, spentMicro, heldMicro, { configured: true, canProceed: true, blockedBy: null, reservationId: existing.id });
  }

  /** Release an unconsumed hold: flip held→released (pessimistic-locked, idempotent). No ledger decrement — the held-sum query keys on live status. */
  async release(orgId: string, reservationId: string): Promise<CreditReleaseResult> {
    return this.ds.transaction(async (em) => {
      const reservation = await em.getRepository(CreditReservation).createQueryBuilder('r').setLock('pessimistic_write').where('r.id = :id AND r.orgId = :orgId', { id: reservationId, orgId }).getOne();
      if (!reservation || reservation.status !== 'held') {
        return { released: false, status: 'noop' };
      }
      reservation.status = 'released';
      await em.getRepository(CreditReservation).save(reservation);
      return { released: true, status: 'released' };
    });
  }

  /**
   * Consume a hold: flip held→consumed (the run actually charged; the real spend
   * now counts via the usage/flow-compute event, so the hold must stop counting).
   * Idempotent.
   *
   * TOK-BUG-012: a hold the reaper already reclaimed answers `status:'expired'`,
   * NOT `'noop'`. The distinction is the caller's only signal that its capacity
   * was freed mid-run and may have been re-reserved — collapsing it into 'noop'
   * (as before) hid a live over-cap charge behind the same response a harmless
   * double-consume produces.
   */
  async consume(orgId: string, reservationId: string, actualCreditsMicro?: string): Promise<CreditConsumeResult> {
    const { consumed, status, releasedDeltaMicro } = await this.ds.transaction((em) =>
      this.consumeIn(em, orgId, reservationId, actualCreditsMicro),
    );
    return { consumed, status, ...(releasedDeltaMicro !== undefined ? { releasedDeltaMicro } : {}) };
  }

  /**
   * TOK-BUG-038 — consume a hold INSIDE the caller's own transaction, the
   * credit-side analogue of BudgetReservationService.consume.
   *
   * UsageService.record uses this to flip the hold in the SAME txn that writes
   * the usage event. Until it did, `spentMicro + heldMicro` counted the same
   * spend twice for the whole window between the charge landing and svc getting
   * around to POST /credit/consume, and every concurrent reserve for that org
   * was gated against the inflated figure — an org near its allotment could be
   * refused admission by its own just-charged run. Sharing the txn also means
   * "charge recorded" and "hold consumed" commit or roll back together: if the
   * record is rejected, the hold survives intact.
   *
   * `admittedAt` is when the consumed hold was made. The charge records it, because
   * the overage limit of that moment is the one that let it through.
   */
  async consumeIn(
    em: EntityManager,
    orgId: string,
    reservationId: string,
    actualCreditsMicro?: string,
  ): Promise<CreditConsumeResult & { admittedAt?: Date }> {
    const reservation = await em.getRepository(CreditReservation).createQueryBuilder('r').setLock('pessimistic_write').where('r.id = :id AND r.orgId = :orgId', { id: reservationId, orgId }).getOne();
    if (!reservation) return { consumed: false, status: 'noop' };
    if (reservation.status === 'expired') return { consumed: false, status: 'expired' };
    if (reservation.status !== 'held') return { consumed: false, status: 'noop' };

    let releasedDeltaMicro: string | undefined;
    if (actualCreditsMicro !== undefined) {
      if (!/^\d+$/.test(actualCreditsMicro)) {
        throw new BadRequestException('actualCreditsMicro must be a non-negative integer string');
      }
      const actual = BigInt(actualCreditsMicro);
      const held = reservation.amountCreditsMicro;
      const delta = held > actual ? held - actual : 0n;
      reservation.amountCreditsMicro = actual;
      releasedDeltaMicro = delta.toString();
    }

    reservation.status = 'consumed';
    await em.getRepository(CreditReservation).save(reservation);
    return {
      consumed: true,
      status: 'consumed',
      admittedAt: reservation.createdAt,
      ...(releasedDeltaMicro !== undefined ? { releasedDeltaMicro } : {}),
    };
  }

  /**
   * TOK-BUG-012 heartbeat: a still-running owner pushes its hold's soft expiry
   * out by another max-hold TTL, so the reaper stops treating "slow" as "leaked".
   *
   * Without this, the absolute TTL reclaimed LIVE holds — any flow whose
   * admission→charge window exceeds CREDIT_RESERVATION_MAX_HOLD_MS (LLM chains,
   * large batches) had its capacity handed to the next reserver while it was
   * still running, and both charged. The TTL itself stays (it is the leak
   * backstop, and the alternative — expiry at periodEnd — let a leaked hold lock
   * capacity for a whole billing period); the heartbeat is how a legitimate
   * long-running owner opts out of it.
   *
   * The new expiry runs through the same min(periodEnd, now + TTL) derivation as
   * reserve(), so no heartbeat can push a hold past the period it gates.
   */
  async extend(orgId: string, reservationId: string, at: Date = new Date(), ttlMs?: number): Promise<CreditExtendResult> {
    const effectiveTtl = ttlMs === undefined ? this.maxHoldMs : Math.min(Math.max(Math.trunc(ttlMs), 1_000), 86_400_000);
    return this.ds.transaction(async (em) => {
      const reservation = await em.getRepository(CreditReservation).createQueryBuilder('r').setLock('pessimistic_write').where('r.id = :id AND r.orgId = :orgId', { id: reservationId, orgId }).getOne();
      if (!reservation) return { extended: false, status: 'noop', expiresAt: null };
      // Reaped: report it distinctly so the caller re-gates BEFORE it charges,
      // rather than discovering the loss at consume time (or not at all).
      if (reservation.status === 'expired') return { extended: false, status: 'expired', expiresAt: null };
      if (reservation.status !== 'held') return { extended: false, status: 'noop', expiresAt: null };

      reservation.expiresAt = computeReservationExpiry(at, reservation.periodEnd, effectiveTtl);
      await em.getRepository(CreditReservation).save(reservation);
      return { extended: true, status: 'extended', expiresAt: reservation.expiresAt };
    });
  }

  /**
   * Reaper for holds whose owner (svc) crashed between reserve() and release/consume.
   * Expires every 'held' reservation past its expiry, batch-capped and oldest-first
   * so a long-outage backlog drains over several ticks. Idempotent. Wired to a
   * leader-elected interval by CreditReservationReaperScheduler.
   *
   * TOK-BUG-012: reclaims to `expired`, not `released` — see expireOne().
   */
  async reconcileExpired(nowOverride?: Date): Promise<number> {
    const now = nowOverride ?? new Date();
    const candidates = await this.resRepo.createQueryBuilder('r').where('r.status = :status', { status: 'held' }).andWhere('r.expiresAt <= :now', { now }).orderBy('r.expiresAt', 'ASC').take(RECONCILE_EXPIRED_BATCH_SIZE).getMany();
    let expired = 0;
    for (const r of candidates) {
      try {
        if (await this.expireOne(r.orgId, r.id, now)) expired += 1;
      } catch (err) {
        this.logger.warn(`reconcileExpired: failed to expire ${r.id}: ${String(err)}`);
      }
    }
    return expired;
  }

  /**
   * Flip one reaped hold held→expired under its row lock.
   *
   * The expiry is RE-CHECKED inside the lock, not trusted from the batch scan:
   * the scan is a plain SELECT, so a heartbeat can commit between it and this
   * write. Without the re-check, extend() would be racy by construction — an
   * owner could heartbeat and still lose its hold to the sweep that had already
   * scanned it.
   */
  private async expireOne(orgId: string, reservationId: string, now: Date): Promise<boolean> {
    return this.ds.transaction(async (em) => {
      const reservation = await em.getRepository(CreditReservation).createQueryBuilder('r').setLock('pessimistic_write').where('r.id = :id AND r.orgId = :orgId', { id: reservationId, orgId }).getOne();
      if (!reservation || reservation.status !== 'held') return false;
      if (reservation.expiresAt.getTime() > now.getTime()) return false;
      reservation.status = 'expired';
      await em.getRepository(CreditReservation).save(reservation);
      return true;
    });
  }

  /**
   * Spend + outstanding holds inside a velocity window, in MICRO-credits — one
   * statement, one snapshot, for the same reason `readSpend` is.
   *
   * Holds key on `created_at` here, not `period_start` as the period ledger
   * does: a hold's period_start is the billing period and says nothing about
   * which day it was taken, but "how much has this org committed to spending
   * today" is exactly what a daily cap asks.
   */
  private async windowUsedMicro(em: EntityManager, orgId: string, start: Date, end: Date): Promise<bigint> {
    const rows: Array<{ used: string }> = await em.query(
      `SELECT (
           (SELECT COALESCE(SUM(credits_charged_micro), 0) FROM usage_events WHERE org_id = $1 AND occurred_at >= $2 AND occurred_at < $3)
         + (SELECT COALESCE(SUM(credits_charged_micro), 0) FROM flow_compute_events WHERE org_id = $1 AND occurred_at >= $2 AND occurred_at < $3)
         + (SELECT COALESCE(SUM(amount_credits_micro), 0) FROM credit_reservations WHERE org_id = $1 AND status = 'held' AND created_at >= $2 AND created_at < $3)
       )::text AS used`,
      [orgId, start, end],
    );
    return BigInt(rows[0]?.used ?? '0');
  }

  /**
   * Which velocity windows the REQUESTED hold would push over their cutoff.
   *
   * `used + amount > cutoff` — strict, and `used` already includes the amount
   * being reserved, mirroring the period test one line up (`spent + held +
   * amount > effectiveLimit`). Spending exactly up to a cap is allowed; the
   * credit that would cross it is not.
   *
   * Cutoffs are authored in whole credits, so they scale up to micro rather
   * than flooring the measured spend down — flooring here would silently grant
   * up to a credit of headroom past a cap on every check.
   */
  private async evaluateVelocityWindows(em: EntityManager, orgId: string, caps: VelocityCaps, at: Date, amountMicro: bigint): Promise<{ day: boolean; week: boolean }> {
    const { day, week } = resolveVelocityWindows(at);
    const dailyCutoff = normalizeCap(caps.dailyCutoffCredits);
    const weeklyCutoff = normalizeCap(caps.weeklyCutoffCredits);
    const dayBreached = dailyCutoff !== null && (await this.windowUsedMicro(em, orgId, day.start, day.end)) + amountMicro > dailyCutoff * MICRO_CREDITS_PER_CREDIT;
    const weekBreached = weeklyCutoff !== null && (await this.windowUsedMicro(em, orgId, week.start, week.end)) + amountMicro > weeklyCutoff * MICRO_CREDITS_PER_CREDIT;
    return { day: dayBreached, week: weekBreached };
  }

  private deriveVerdict(
    policy: ResolvedCreditPolicy,
    grantedCredits: bigint,
    spentMicro: bigint,
    heldMicro: bigint,
    v: { configured: boolean; canProceed: boolean; blockedBy: CreditReserveBlockerENUM | null; reservationId: string | null; boundWindow?: CreditCapWindowENUM | null },
  ): CreditReserveResult {
    const spentCredits = floorToWholeCredits(spentMicro);
    const heldCredits = floorToWholeCredits(heldMicro);
    return {
      configured: v.configured,
      canProceed: v.canProceed,
      reservationId: v.reservationId,
      blockedBy: v.blockedBy,
      billingMode: policy.billingMode,
      allotmentCredits: policy.allotmentCredits,
      grantedCredits,
      spentCredits,
      heldCredits,
      remainingCredits: grantedCredits - spentCredits - heldCredits,
      overageCapCredits: policy.billingMode === BillingModeENUM.POSTPAID ? policy.overageCapCredits : null,
      effectiveLimitCredits: grantedCredits + (overageAllowance(policy) ?? 0n),
      boundWindow: v.boundWindow ?? null,
    };
  }
}
