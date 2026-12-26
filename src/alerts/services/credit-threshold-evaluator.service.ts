import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { runAsAdmin } from '../../db/rls/rls-context.js';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { DataSource, Repository } from 'typeorm';
import { CreditGrantSourceENUM, MeterCapWindowENUM } from '@redbricksoftware/token-svc-sdk/types';
import { resolveCapWindowKey } from '../../meters/services/meter-cap.service.js';
import { CreditGrant } from '../../credit/entities/credit-grant.entity.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import { DeliverCreditAlertJob, EvaluateCreditThresholdsJob, type CreditAlertNotificationType } from '../../jobs/job-payloads.js';
import { periodKeyStart, resolveBillingPeriod } from '../../shared/credit-period.helpers.js';
import { termsInForce } from '../../credit-policy/shared/terms-change.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { tryAcquireCronLease } from '../../shared/cron-leader.helper.js';
import { clearFailedJobForRequeue } from '../../shared/reconcile-requeue.helper.js';
import { OVERAGE_CLOSED } from '../entities/credit-alert-state.entity.js';
import { CreditPolicyService } from '../../credit-policy/services/credit-policy.service.js';
import { CreditGateService } from '../../credit-policy/services/credit-gate.service.js';

const DELIVER_CREDIT_ALERT_OPTIONS = {
  attempts: 6,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: 1000,
  removeOnFail: 1000,
} as const;

interface Fire {
  kind: string;
  type: CreditAlertNotificationType;
  percent?: number;
}

/**
 * Shape of the raw row returned by the credit_alert_state INSERT…RETURNING query.
 * Postgres returns integer 1 in a column named "?column?" when RETURNING 1.
 */
type InsertReturnRow = Record<string, unknown>;

// Flux D Task 16: reconcileUndelivered() bounds — same rationale as
// ThresholdEvaluatorService's TOKSVC-PERF-006/007 sweep. credit_alert_state
// rows are never pruned, so the undelivered-only scan is bounded to a
// recent, meaningful window and capped per tick.
const RECONCILE_MAX_AGE_DAYS = 35;
const RECONCILE_BATCH_SIZE = 500;

/** Shape of the raw row returned by the reconcileUndelivered query. */
interface UndeliveredCreditStateRow {
  org_id: string;
  period_key: string;
  threshold_kind: string;
  // Fire-time snapshot (TOK-BUG-011 residual) — both null on a row fired
  // before the snapshot columns existed; see reconcileUndelivered().
  spent_credits: string | null;
  allotment_credits: string | null;
}

/**
 * Inverse of the `fires.push(...)` construction in evaluate(): derive the
 * notification {type, percent} from a persisted threshold_kind so the
 * reconcile sweep can rebuild a DeliverCreditAlertJob payload without a
 * point-in-time snapshot of the original fire.
 */
function classifyThresholdKind(kind: string): { type: CreditAlertNotificationType; percent?: number } {
  if (kind === 'CUTOFF') return { type: 'CREDIT_EXHAUSTED' };
  if (kind === 'OVERAGE_STARTED') return { type: 'CREDIT_OVERAGE_STARTED' };
  if (kind === 'OVERAGE_CAP') return { type: 'CREDIT_OVERAGE_CAP' };
  if (kind === OVERAGE_CLOSED) return { type: 'CREDIT_OVERAGE_CLOSED' };
  if (kind.startsWith('DAILY_WARN_') || kind.startsWith('WEEKLY_WARN_')) return { type: 'CREDIT_VELOCITY_WARNING' };
  if (kind.startsWith('DAILY_CUTOFF_') || kind.startsWith('WEEKLY_CUTOFF_')) return { type: 'CREDIT_VELOCITY_CUTOFF' };
  if (kind.startsWith('PCT_')) return { type: 'CREDIT_THRESHOLD', percent: Number(kind.slice(4)) };
  throw new Error(`unrecognized credit_alert_state.threshold_kind: ${kind}`);
}

/**
 * Flux D Task 15 — percent-of-allotment credit threshold evaluator.
 *
 * Companion to ThresholdEvaluatorService (cents-denominated day/week/month/year
 * budget caps): this one evaluates credit-denominated thresholds against the
 * ORG'S BILLING PERIOD (Task 2's resolveBillingPeriod), scoped by
 * credit_alert_state (Task 14) rather than alert_state.
 *
 * Deliberately re-derives spend from CreditGateService.creditVerdict() (the
 * DB-authoritative period sum) on every run rather than trusting a point-in-time
 * job payload or the `crspent:` cache (Task 7) — the job carries only `orgId`,
 * so a dropped/delayed enqueue is self-healing: the next EVALUATE_CREDIT_THRESHOLDS
 * run for the org recomputes from scratch and still fires any threshold that was
 * missed.
 *
 * Denominator for the percent thresholds is `allotment + rollover` for the
 * CURRENT billing period (not the lifetime granted-credit sum CreditGateService
 * uses for its own cutoff math) — a rollover grant is scoped to the period it
 * rolled into via `credit_grants.period_key`, so summing ROLLOVER-source grants
 * for `periodKey` gives exactly the in-period rollover-in amount.
 */
@Injectable()
export class CreditThresholdEvaluatorService {
  private readonly logger = new Logger(CreditThresholdEvaluatorService.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly policy: CreditPolicyService,
    private readonly gate: CreditGateService,
    @InjectRepository(CreditGrant) private readonly grants: Repository<CreditGrant>,
    @InjectQueue(QUEUE_NAME) private readonly jobs: Queue,
    private readonly ds: DataSource,
  ) {}

  async evaluate(job: EvaluateCreditThresholdsJob): Promise<void> {
    const now = new Date();
    const policy = termsInForce(await this.policy.getForOrg(job.orgId), now);
    const { periodKey } = resolveBillingPeriod(policy.billingPeriod, now);
    const verdict = await this.gate.creditVerdict(job.orgId, now);
    const allotment = verdict.allotmentCredits; // of this period: a decrease only counts from the next one
    const hasVelocityWarnings = policy.dailyWarningCredits !== null || policy.weeklyWarningCredits !== null;
    const hasVelocityCutoffs = policy.dailyCutoffCredits !== null || policy.weeklyCutoffCredits !== null;
    if (allotment <= 0n && !hasVelocityWarnings && !hasVelocityCutoffs) return; // nothing to threshold against

    const fires: Fire[] = [];
    let denom = allotment;
    const spent = verdict.spentCredits;

    if (allotment > 0n) {
      // Denominator = allotment + in-period rollover (per decision) — distinct
      // from creditVerdict's own grantedCredits, which sums ALL live grants
      // (allotment + rollover + non-expiring top-ups) and is used for cutoff
      // enforcement, not percent-of-allotment alerting.
      const rolloverIn = await this.rolloverForPeriod(job.orgId, periodKey);
      denom = allotment + rolloverIn;

      for (const pct of policy.thresholdPercents) {
        // spent/denom >= pct/100  <=>  spent*100 >= pct*denom (integer-safe, no float division)
        if (denom > 0n && spent * 100n >= BigInt(pct) * denom) {
          fires.push({ kind: `PCT_${pct}`, type: 'CREDIT_THRESHOLD', percent: pct });
        }
      }
      if (verdict.periodLimitReached) {
        fires.push({ kind: 'CUTOFF', type: 'CREDIT_EXHAUSTED' });
      } else if (verdict.configured && spent >= verdict.grantedCredits) {
        // Out of credits, but not stopped: a postpaid org runs on as billed overage.
        fires.push({ kind: 'OVERAGE_STARTED', type: 'CREDIT_OVERAGE_STARTED' });
      }
      if (verdict.overageCapCredits != null && verdict.periodLimitReached && verdict.blockedBy === 'CREDITS') {
        fires.push({ kind: 'OVERAGE_CAP', type: 'CREDIT_OVERAGE_CAP' });
      }
    }

    if (hasVelocityWarnings && verdict.warnings) {
      const dayKey = now.toISOString().slice(0, 10);
      const weekKey = resolveCapWindowKey(MeterCapWindowENUM.WEEK, now);
      for (const w of verdict.warnings) {
        if (w.kind === 'DAILY_WARNING') {
          fires.push({ kind: `DAILY_WARN_${dayKey}`, type: 'CREDIT_VELOCITY_WARNING' });
        } else if (w.kind === 'WEEKLY_WARNING') {
          fires.push({ kind: `WEEKLY_WARN_${weekKey}`, type: 'CREDIT_VELOCITY_WARNING' });
        }
      }
    }

    if (hasVelocityCutoffs && !verdict.canProceed && verdict.blockedBy === 'CREDITS') {
      const dayKey = now.toISOString().slice(0, 10);
      const weekKey = resolveCapWindowKey(MeterCapWindowENUM.WEEK, now);
      if (verdict.boundWindow === 'DAY') {
        fires.push({ kind: `DAILY_CUTOFF_${dayKey}`, type: 'CREDIT_VELOCITY_CUTOFF' });
      } else if (verdict.boundWindow === 'WEEK') {
        fires.push({ kind: `WEEKLY_CUTOFF_${weekKey}`, type: 'CREDIT_VELOCITY_CUTOFF' });
      }
    }

    for (const f of fires) {
      // Same claim-once dedup mechanism as ThresholdEvaluatorService against
      // alert_state: an atomic INSERT … ON CONFLICT DO NOTHING RETURNING 1
      // against credit_alert_state's (org_id, period_key, threshold_kind) PK.
      //
      // TOK-BUG-011 residual: spent_credits/allotment_credits snapshot the
      // values AS OF THIS FIRE — reconcileUndelivered() replays them instead
      // of re-querying current policy/spend (see that method's own doc
      // comment for why re-querying produced stale-or-inconsistent resends).
      const inserted: InsertReturnRow[] = await this.ds.query(
        `INSERT INTO credit_alert_state (org_id, period_key, threshold_kind, spent_credits, allotment_credits)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, period_key, threshold_kind) DO NOTHING
         RETURNING 1`,
        [job.orgId, periodKey, f.kind, spent.toString(), allotment.toString()],
      );
      if (inserted.length === 0) continue; // already fired this period — dedup

      const payload: DeliverCreditAlertJob = {
        orgId: job.orgId,
        periodKey,
        thresholdKind: f.kind,
        type: f.type,
        spentCredits: spent.toString(),
        allotmentCredits: allotment.toString(),
        percent: f.percent,
      };
      // Deterministic jobId (mirrors deliverAlertJobId in threshold-evaluator.service.ts):
      // collapses concurrent evaluate() runs for the same (org, period, kind) to a
      // single BullMQ job while it's still in the queue.
      await this.jobs.add(JOB_NAMES.DELIVER_CREDIT_ALERT, payload, {
        ...DELIVER_CREDIT_ALERT_OPTIONS,
        jobId: `deliver-credit-alert|${job.orgId}|${periodKey}|${f.kind}`,
      });
      this.logger.log(`Credit alert fired: org=${job.orgId} period=${periodKey} kind=${f.kind} spent=${spent}/${denom}`);
    }
  }

  /**
   * Task 16 leader-elected sweep. Mirrors ThresholdEvaluatorService's
   * reconcileUndeliveredCron (TOKSVC-BUG-014): the lease TTL (4 min) is kept
   * strictly below the 5-min cron period so it always expires before the
   * next tick can re-acquire, and a cron failure is swallowed (never let it
   * propagate — that would block the scheduler's next tick).
   */
  @Cron('*/5 * * * *')
  async reconcileUndeliveredCron(): Promise<void> {
    if (!(await tryAcquireCronLease(this.redis, 'credit-alert-reconciler', 4 * 60 * 1000, this.logger))) {
      return; // silent skip — another pod holds the lease
    }
    try {
      await runAsAdmin(() => this.reconcileUndelivered());
    } catch (err) {
      this.logger.error('reconcileUndeliveredCron failed', err instanceof Error ? err.stack : String(err));
    }
  }

  /**
   * Re-enqueue DELIVER_CREDIT_ALERT for any credit_alert_state row whose
   * delivered_at is still NULL — i.e. svc has not taken it yet (svc was away
   * for longer than the job tried, job crash, BullMQ outage, the
   * fire-then-enqueue gap between evaluate()'s claim INSERT and jobs.add()),
   * or it is an OVERAGE_CLOSED row, which only this sweep sends. The deterministic jobId
   * (identical construction to evaluate()'s) makes a re-enqueue idempotent
   * against a job still sitting in the queue.
   *
   * TOK-BUG-005/TOK-BUG-011: delivered_at is stamped as soon as svc took the
   * alert, BEFORE the optional webhook is attempted — so
   * a permanently-down webhook no longer keeps a row perpetually undelivered
   * here. Once delivered_at is set, this sweep leaves the row alone even if
   * BullMQ's own bounded webhook retry (attempts:6) has separately exhausted
   * and landed the job in 'failed'.
   *
   * TOK-BUG-011 residual: the payload replays the FIRE-TIME snapshot
   * (spent_credits/allotment_credits, written by evaluate()'s claim INSERT)
   * rather than re-querying current policy/spend. Replaying what actually
   * happened at fire_at is correct on its own terms (a resend describes a
   * past event, not the org's current state) and also closes a real
   * inconsistency the old re-query had: `percent` is derived from the
   * immutable threshold_kind, so pairing it with a FRESHLY re-queried
   * spentCredits/allotmentCredits could produce a payload where the numbers
   * no longer add up to the stated percent if the allotment changed between
   * fire and reconcile. Falls back to the old re-query ONLY for a row fired
   * before the snapshot columns existed (both null) — unbatched, per
   * ThresholdEvaluatorService.reconcileUndelivered's (TOKSVC-PERF-006/007)
   * own rationale for why that's an acceptable trade-off on an
   * undelivered-only path (normally zero rows, non-zero only during a
   * delivery outage) — and self-limiting: every row this fallback processes
   * gets a snapshot on its NEXT fire, so the unbatched path only ever
   * applies to the pre-migration backlog.
   *
   * Per-row try/catch (final-review FIX-BEFORE-CLOSE): rows are processed
   * `fired_at ASC`, so a single poison row (unrecognized threshold_kind)
   * must not abort the loop — every row behind it would otherwise never be
   * reconciled again.
   */
  async reconcileUndelivered(): Promise<void> {
    const undelivered: UndeliveredCreditStateRow[] = await this.ds.query(
      `SELECT org_id, period_key, threshold_kind, spent_credits, allotment_credits
       FROM credit_alert_state
       WHERE delivered_at IS NULL
         AND fired_at >= now() - interval '${RECONCILE_MAX_AGE_DAYS} days'
       ORDER BY fired_at ASC
       LIMIT ${RECONCILE_BATCH_SIZE}`,
    );

    if (undelivered.length === 0) return;

    this.logger.log(`reconcileUndelivered: found ${undelivered.length} credit_alert_state row(s) with no delivery — re-enqueuing`);

    let skipped = 0;
    for (const row of undelivered) {
      try {
        const { type, percent } = classifyThresholdKind(row.threshold_kind);

        let spentCredits: string;
        let allotmentCredits: string;
        if (row.spent_credits != null && row.allotment_credits != null) {
          spentCredits = row.spent_credits;
          allotmentCredits = row.allotment_credits;
        } else {
          // Legacy row, fired before the snapshot columns existed — no
          // fire-time record exists to replay, so fall back to current state.
          const periodStart = periodKeyStart(row.period_key); // from the key itself: the billing period may have changed since
          if (!periodStart) throw new Error(`unreadable credit_alert_state.period_key: ${row.period_key}`);
          const verdict = await this.gate.creditVerdict(row.org_id, periodStart);
          spentCredits = verdict.spentCredits.toString();
          allotmentCredits = verdict.allotmentCredits.toString();
        }

        const payload: DeliverCreditAlertJob = {
          orgId: row.org_id,
          periodKey: row.period_key,
          thresholdKind: row.threshold_kind,
          type,
          spentCredits,
          allotmentCredits,
          percent,
        };
        const jobId = `deliver-credit-alert|${row.org_id}|${row.period_key}|${row.threshold_kind}`;

        // Review follow-up: a job that already exhausted its 6 retries sits in
        // 'failed' (removeOnFail: 1000 retains it) and would otherwise make
        // this add() a silent no-op forever — see reconcile-requeue.helper.ts.
        await clearFailedJobForRequeue(this.jobs, jobId);
        await this.jobs.add(JOB_NAMES.DELIVER_CREDIT_ALERT, payload, {
          ...DELIVER_CREDIT_ALERT_OPTIONS,
          jobId,
        });

        this.logger.log(`reconcileUndelivered: re-enqueued DELIVER_CREDIT_ALERT org=${row.org_id} period=${row.period_key} kind=${row.threshold_kind}`);
      } catch (err) {
        // FIX-BEFORE-CLOSE (final review): one poison row (e.g. an
        // unrecognized threshold_kind from a manual insert or a future
        // C-workstream kind) must not abort the sweep — rows are processed
        // `fired_at ASC`, so without this catch every row behind it would
        // never be reconciled. Count-only log, no row payload (no PII).
        skipped++;
        this.logger.error(`reconcileUndelivered: skipped 1 row after error (${skipped} skipped so far this sweep)`, err instanceof Error ? err.stack : String(err));
      }
    }
  }

  private async rolloverForPeriod(orgId: string, periodKey: string): Promise<bigint> {
    const r = await this.grants
      .createQueryBuilder('g')
      .select('COALESCE(SUM(g.amount_credits), 0)', 'sum')
      .where('g.org_id = :orgId', { orgId })
      .andWhere('g.source = :source', { source: CreditGrantSourceENUM.ROLLOVER })
      .andWhere('g.period_key = :periodKey', { periodKey })
      .getRawOne<{ sum: string }>();
    return BigInt(r?.sum ?? '0');
  }
}
