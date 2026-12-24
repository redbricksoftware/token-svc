import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { DeliverBillingJob } from '../../jobs/job-payloads.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { endOfPeriodUTC, startOfMonthUTC } from '../../shared/period.helpers.js';
import { BillingExportRun, BillingExportStatus } from '../entities/billing-export-run.entity.js';
import { canonicalJson } from '../utils/canonical-json.js';
import { BREAKDOWN_SQL, BreakdownRow, mapBreakdownRows } from '../utils/breakdown-query.js';
import { adoptOldRuns, claimRunContents, payloadOf, type RunContents } from '../utils/run-contents.js';
import { URL_PLACEHOLDER } from '../utils/url-placeholder.js';
import { clearFinishedJobForRequeue } from '../../shared/reconcile-requeue.helper.js';
import { decodeCursor, encodeCursor } from '../../shared/opaque-cursor.helper.js';

type BuiltRun = RunContents & Pick<BillingExportRun, 'id' | 'orgId' | 'periodStart' | 'periodEnd'>;

/** Shape of the (createdAt, id) keyset cursor for listAll() (BILL-1/BILL-10/BILL-11). */
interface BillingExportCursorPayload {
  createdAt: string;
  id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** All valid values of BillingExportStatus, used for query-param validation (BILL-11). */
export const BILLING_EXPORT_STATUSES: BillingExportStatus[] = ['pending', 'delivered', 'failed'];

/**
 * How long a `pending` row must be younger than before a re-run while still
 * pending is considered "in-flight" and refused (BILL-2).
 * Mirrors StartupReconcilerService.STALE_MS.
 */
const PENDING_STALE_MS = 5 * 60 * 1000;

/** One delivery job per org and period. Separator is `|` (not `:`) — BullMQ rejects `:` in jobIds. */
export function deliveryJobId(orgId: string, periodStart: Date): string {
  return `billing-deliver|${orgId}|${periodStart.toISOString()}`;
}

@Injectable()
export class BillingExportService {
  constructor(
    @InjectRepository(BillingExportRun) private readonly runRepo: Repository<BillingExportRun>,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    private readonly ds: DataSource,
    @InjectQueue(QUEUE_NAME) private readonly jobs: Queue,
  ) {}

  /**
   * Cron path: skips if ANY row already exists for `(orgId, periodStart)`,
   * regardless of status. Per spec §7, the cron does NOT auto-retry past
   * failures — a `failed` row must be re-issued explicitly via the manual
   * re-run endpoint (`enqueueRerun`).
   */
  async enqueueIfMissing(orgId: string, periodStart: Date): Promise<{ skipped: boolean; runId?: string }> {
    const existing = await this.runRepo.findOne({ where: { orgId, periodStart } });
    if (existing) return { skipped: true };
    const runId = await this.claimAndEnqueue(orgId, periodStart, null);
    return runId === null ? { skipped: true } : { skipped: false, runId };
  }

  /**
   * Manual rerun path: sends the month again as it was (or for the first time), unless the row is `pending` and its
   * last write is younger than the stale window (BILL-2 — double-deliver guard).
   *
   * Also rejects periods whose `periodStart >= current month start` (BILL-9 —
   * incomplete-month guard). The controller applies the same gate for a friendly
   * message, but enforcing it HERE means any caller (a maintenance script, a
   * future endpoint) is protected too — this is the authoritative service gate.
   */
  async enqueueRerun(orgId: string, periodStart: Date): Promise<string> {
    // BILL-9: refuse an incomplete (current/future) month at the service boundary.
    const currentMonthStart = this.currentMonthStart();
    if (periodStart >= currentMonthStart) {
      throw new BadRequestException(`Cannot export an incomplete month: period ${periodStart.toISOString().slice(0, 7)} starts at or after ` + `the current month (${currentMonthStart.toISOString().slice(0, 7)}). Only past months are allowed.`);
    }

    // BILL-2: refuse re-run while a fresh pending row is in-flight. Freshness keys on
    // `updatedAt` (bumped by the ON CONFLICT upsert), NOT `createdAt` — a pre-existing
    // row keeps its original createdAt across re-runs, so a createdAt check reads a
    // just-set pending row as ancient and waves a double-clicked re-run straight past.
    const existing = await this.runRepo.findOne({ where: { orgId, periodStart } });
    if (existing && existing.status === 'pending') {
      const ageMs = Date.now() - existing.updatedAt.getTime();
      if (ageMs < PENDING_STALE_MS) {
        throw new BadRequestException(`A delivery for this period is already in-flight (status=pending, age=${Math.round(ageMs / 1000)}s). ` + `Wait ${Math.ceil((PENDING_STALE_MS - ageMs) / 1000)}s or check BullMQ.`);
      }
    }
    // A worker is delivering this period right now (a retry can start long after
    // the row was last written). Resetting the row under it would lose either its
    // result or this re-run.
    if ((await this.jobs.getJobState(deliveryJobId(orgId, periodStart))) === 'active') {
      throw new BadRequestException('A delivery for this period is already in-flight (job active). Try again when it has finished.');
    }
    const runId = await this.claimAndEnqueue(orgId, periodStart, existing);
    if (runId === null) throw new BadRequestException('Another re-run of this period was started at the same moment. Check its result before starting a new one.');
    return runId;
  }

  /**
   * Resets the run to `pending` and queues its delivery, but only if the row is
   * still as the caller saw it. Of several requests made at the same moment one
   * delivers; the others get null, even when that delivery is already done by the
   * time they get here.
   */
  private async claimAndEnqueue(orgId: string, periodStart: Date, seen: BillingExportRun | null): Promise<string | null> {
    const periodEnd = endOfPeriodUTC('month', periodStart);
    const org = await this.orgRepo.findOne({ where: { id: orgId } });
    // BILL-16: a well-formed-but-non-existent org UUID (ParseUUIDPipe validates format,
    // not existence) is a client error — surface a 404, never an opaque 500.
    if (!org) throw new NotFoundException(`Organization ${orgId} not found`);

    // BILL-15: everything up to the payload hash is one transaction, committed BEFORE the
    // enqueue. So there is a complete row or none: a pending row without its hash would be
    // delivered without the BILL-5 check, or never.
    const runId = await this.ds.transaction(async (manager) => {
      await adoptOldRuns(manager, orgId);
      const run = seen ? await this.reset(manager, seen) : await this.create(manager, orgId, periodStart, periodEnd);
      if (!run) return null;
      // lineItemsUrl carries a STABLE placeholder: each delivery signs a URL of its own,
      // which must not change the hash. BILL-14.
      const payloadHash = createHash('sha256')
        .update(canonicalJson(payloadOf(run, org.currency, `${URL_PLACEHOLDER}${run.id}`)))
        .digest('hex');
      await manager.query(`UPDATE billing_export_runs SET payload_hash = $1, built_hash = $1, updated_at = clock_timestamp() WHERE id = $2`, [payloadHash, run.id]);
      return run.id;
    });
    if (runId === null) return null;

    // BILL-2: deterministic jobId, so one period never has two deliveries queued.
    // BullMQ ignores an add() whose id still exists, retained finished jobs included,
    // so a finished one goes first. A waiting or delayed one stays and delivers.
    const jobId = deliveryJobId(orgId, periodStart);
    await clearFinishedJobForRequeue(this.jobs, jobId);
    const jobData: DeliverBillingJob = {
      exportRunId: runId,
      orgId,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
    };
    await this.jobs.add(JOB_NAMES.DELIVER_BILLING, jobData, {
      jobId,
      attempts: 10,
      backoff: { type: 'exponential', delay: 60_000 },
      removeOnComplete: 1000,
      removeOnFail: 1000,
    });

    return runId;
  }

  /** The first export of a month. Null if another request has just made it. */
  private async create(em: EntityManager, orgId: string, periodStart: Date, periodEnd: Date): Promise<BuiltRun | null> {
    const inserted: Array<{ id: string }> = await em.query(
      `INSERT INTO billing_export_runs (org_id, period_start, period_end, total_cost_cents, event_count, status, payload_hash, built_hash)
       VALUES ($1, $2, $3, 0, 0, 'pending', '', '') ON CONFLICT (org_id, period_start) DO NOTHING RETURNING id`,
      [orgId, periodStart, periodEnd],
    );
    if (inserted.length === 0) return null;
    const key = { id: inserted[0].id, orgId, periodStart, periodEnd };
    const contents = await claimRunContents(em, key);
    await em.query(`UPDATE billing_export_runs SET total_cost_cents = $1, event_count = $2, breakdown_json = $3::jsonb, late_json = $4::jsonb, not_billed_json = $5::jsonb WHERE id = $6`, [
      contents.totalCostCents.toString(),
      contents.eventCount.toString(),
      JSON.stringify(contents.breakdownJson),
      contents.lateJson && JSON.stringify(contents.lateJson),
      JSON.stringify(contents.notBilledJson),
      key.id,
    ]);
    return { ...key, ...contents };
  }

  /**
   * Sends a month again, as it was: the receiver may have it already, also after a delivery
   * that failed. Usage recorded since goes into the next export. (D97) Null if the row has
   * changed since the caller saw it.
   */
  private async reset(em: EntityManager, seen: BillingExportRun): Promise<BuiltRun | null> {
    const [reset]: [unknown[], number] = await em.query(
      `UPDATE billing_export_runs
          SET status = 'pending', attempts = 0, last_error = NULL, delivered_at = NULL, updated_at = clock_timestamp()
        WHERE id = $1 AND date_trunc('milliseconds', updated_at) = $2
        RETURNING id`,
      [seen.id, seen.updatedAt],
    );
    if (reset.length === 0) return null;
    const run = await em.getRepository(BillingExportRun).findOneByOrFail({ id: seen.id });
    if (run.breakdownJson !== null) return run;
    // Exported before the breakdown was kept (BILL-4).
    const rows: BreakdownRow[] = await em.query(BREAKDOWN_SQL, [run.orgId, run.periodStart, run.periodEnd]);
    const breakdownJson = mapBreakdownRows(rows);
    await em.query(`UPDATE billing_export_runs SET breakdown_json = $1::jsonb WHERE id = $2`, [JSON.stringify(breakdownJson), seen.id]);
    return { ...run, breakdownJson };
  }

  /**
   * Cross-org list — paginated by (createdAt DESC, id DESC).
   * Cursor is an opaque base64url encoding of `{ createdAt: ISO, id: uuid }`
   * (BILL-1, BILL-10, BILL-11; encode/decode mechanics shared via
   * opaque-cursor.helper.ts, TOKSVC-QUAL-008 — was base64 non-url-safe with a
   * hand-rolled decoder before).
   *
   * BILL-10: createdAt stored at ms granularity in the cursor; Postgres stores µs.
   * A boundary row whose µs component is non-zero may be skipped on the next page.
   * This is an accepted approximation: for admin list views the occasional
   * off-by-one on identical-ms boundaries is benign. Documented here so it can
   * be tightened (raw µs epoch in cursor) if needed without changing callers.
   */
  async listAll(opts: { orgId?: string; status?: string; cursor?: string; limit?: number } = {}): Promise<{
    items: BillingExportRun[];
    nextCursor: string | null;
  }> {
    // BILL-11: validate status against the known enum.
    if (opts.status !== undefined && !BILLING_EXPORT_STATUSES.includes(opts.status as BillingExportStatus)) {
      throw new BadRequestException(`Invalid status '${opts.status}'. Must be one of: ${BILLING_EXPORT_STATUSES.join(', ')}`);
    }

    // BILL-11/TOKSVC-BUG-025: a non-finite limit (?limit=abc → NaN) must fall back to the
    // default, never reach `.take(NaN + 1)` where TypeORM throws an opaque 500.
    const rawLimit = Number(opts.limit ?? 100);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 500) : 100;
    const qb = this.runRepo.createQueryBuilder('r');
    if (opts.orgId) qb.andWhere('r.orgId = :orgId', { orgId: opts.orgId });
    if (opts.status) qb.andWhere('r.status = :status', { status: opts.status });
    if (opts.cursor) {
      // BILL-1: decode returns null (never throws) on malformed input;
      // validate the payload shape/content ourselves before use.
      const decoded = decodeCursor<BillingExportCursorPayload>(opts.cursor);
      const createdAtValid = decoded && typeof decoded.createdAt === 'string' && Number.isFinite(Date.parse(decoded.createdAt));
      const idValid = decoded && typeof decoded.id === 'string' && UUID_RE.test(decoded.id);
      if (!decoded || !createdAtValid || !idValid) {
        throw new BadRequestException('invalid cursor');
      }
      qb.andWhere('(r.createdAt, r.id) < (:cAt, :cId)', {
        cAt: new Date(decoded.createdAt),
        cId: decoded.id,
      });
    }
    qb.orderBy('r.createdAt', 'DESC')
      .addOrderBy('r.id', 'DESC')
      .take(limit + 1);
    const rows = await qb.getMany();
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last ? encodeCursor<BillingExportCursorPayload>({ createdAt: last.createdAt.toISOString(), id: last.id }) : null;
    return { items, nextCursor };
  }

  /** Returns the start of the current calendar month in UTC. */
  currentMonthStart(): Date {
    return startOfMonthUTC(new Date());
  }
}
