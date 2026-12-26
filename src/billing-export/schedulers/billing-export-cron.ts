import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { OrgBillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { runAsAdmin, runWithOrgSubtree } from '../../db/rls/rls-context.js';
import { startOfMonthUTC } from '../../shared/period.helpers.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { tryAcquireCronLease } from '../../shared/cron-leader.helper.js';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { CATCH_UP_MONTHS, hasLateUsage } from '../utils/run-contents.js';
import { BillingExportService } from '../services/billing-export.service.js';

/**
 * Daily 00:30 UTC cron that triggers monthly billing exports.
 *
 * For each org with `is_active = true` AND
 * `billing_export_day_of_month == today.getUTCDate()` (clamped to daysInMonth),
 * computes `periodStart = startOfMonthUTC(today - 1 month)` and calls
 * `BillingExportService.enqueueIfMissing(orgId, periodStart)`.
 *
 * BILL-6: day-29/30/31 orgs are not skipped in short months — billingExportDayOfMonth
 * is clamped to `min(billingExportDayOfMonth, daysInCurrentMonth)` so an org configured
 * for day 31 that runs in February (28 days) gets exportDay=28 and fires on Feb-28.
 *
 * BILL-12: periods with 0 usage events are skipped (no $0 webhook).
 * BILL-13: one bad org does not abort the entire cron run.
 *
 * Per spec §7, the cron does NOT auto-retry past failures — that's the
 * manual re-run endpoint's job. `enqueueIfMissing` skips ANY existing row
 * regardless of status.
 */
@Injectable()
export class BillingExportCron {
  private readonly logger = new Logger(BillingExportCron.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    @InjectRepository(BillingExportRun) private readonly runRepo: Repository<BillingExportRun>,
    private readonly billingExport: BillingExportService,
  ) {}

  /**
   * @param todayOverride Inject a fixed "today" for deterministic testing of
   *   the month-boundary / catch-up logic (TOKSVC-TEST-005). Never passed in
   *   production — @Cron always calls run() with no arguments.
   */
  @Cron('30 0 * * *') // daily 00:30 UTC
  async run(todayOverride?: Date): Promise<{ orgsTriggered: number }> {
    // Leader election: only one pod should run the cron per day. TTL = 2 h
    // (well above the cron period of 24 h — any pod that wins will hold the
    // lease for the full 2 h window before it auto-expires, so a restart storm
    // won't cause a second replica to fire the cron within the same UTC day).
    if (!(await tryAcquireCronLease(this.redis, 'billing-export-cron', 2 * 60 * 60 * 1000, this.logger))) {
      this.logger.log('token_svc.billing_export.cron leader=false skip');
      return { orgsTriggered: 0 };
    }
    const today = todayOverride ?? new Date();
    const dayUtc = today.getUTCDate();

    // Compute the prior month's first day in UTC. Date.UTC() handles the
    // year-boundary case (month=-1 → December of previous year).
    const lastMonthFirst = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
    const periodStart = startOfMonthUTC(lastMonthFirst);

    // BILL-6 (corrected): clamp to days in the CURRENT (cron-run) month.
    // `today.getUTCDate()` is a day in the current month, so the clamp must use the
    // current month's day count — not the prior month's.  A day-31 org running in
    // February (exporting January) needs exportDay = min(31,28) = 28 to match
    // today.getUTCDate() == 28.  Using the prior month's day count would give
    // min(31,31)=31, which never matches any day in February.
    const daysInCurrentMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)).getUTCDate();

    // All active INDEPENDENT billing entities — ROLL_UP_TO_PARENT children roll into their billingOrgId (zero double-billing).
    const orgs = await runAsAdmin(() =>
      this.orgRepo.find({ where: { isActive: true, billingMode: OrgBillingModeENUM.INDEPENDENT } }),
    );

    let triggered = 0;
    let skipped = 0;
    let errors = 0;

    for (const org of orgs) {
      // BILL-6: clamp billingExportDayOfMonth to actual days in the CURRENT month.
      const exportDay = Math.min(org.billingExportDayOfMonth, daysInCurrentMonth);
      if (exportDay !== dayUtc) continue;

      try {
        await runWithOrgSubtree(org.id, async () => {
          // BILL-12: skip if the period has 0 usage events (no $0 webhook).
          const hasEvents = (await this.periodHasEvents(org.id, periodStart)) || (await this.hasLateUsage(org.id, periodStart));
          if (!hasEvents) {
            this.logger.log(`token_svc.billing_export.cron org=${org.id} period=${periodStart.toISOString()} skipped=zero_usage`);
            skipped++;
            return;
          }

          const result = await this.billingExport.enqueueIfMissing(org.id, periodStart);
          if (!result.skipped) triggered++;
        });
      } catch (err) {
        // BILL-13: one bad org does not abort the entire run.
        errors++;
        this.logger.error(`token_svc.billing_export.cron org=${org.id} period=${periodStart.toISOString()} error: ${String(err)}`);
      }
    }

    this.logger.log(`token_svc.billing_export.cron orgs=${orgs.length} triggered=${triggered} ` + `skipped_zero=${skipped} errors=${errors} period=${periodStart.toISOString()}`);

    // Catch-up sweep: enqueue any active org missing the row of last period or of
    // one of the periods before, provided it also has events for the period
    // (BILL-12 respected here too). Pass the day + daysInCurrentMonth so the sweep can apply the same clamped
    // day-of-month check (H48: an org configured for day 25 must not be
    // catch-up-fired on the 1st). Reuses the SAME active-org list fetched above
    // (TOKSVC-PERF-009/010) instead of re-querying the full organizations table
    // a second time in the same tick.
    for (let back = 0; back < CATCH_UP_MONTHS; back++) {
      const missed = new Date(Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth() - back, 1));
      // The export day of every month before the last one is over, whatever day it was.
      await this.catchUpMissingRows(orgs, missed, back === 0 ? dayUtc : daysInCurrentMonth, daysInCurrentMonth, back === 0);
    }

    return { orgsTriggered: triggered };
  }

  /**
   * Returns true if there is at least one usage_events row for this org
   * within the calendar month starting at periodStart.
   *
   * Uses a true EXISTS probe (TOKSVC-PERF-011) rather than
   * `SELECT COUNT(*) ... LIMIT 1` — the LIMIT there applied only to the single
   * aggregate output row, so Postgres still computed the FULL count first
   * (a whole-month index range scan) just to answer a boolean. EXISTS stops
   * at the first matching row.
   */
  private async periodHasEvents(orgId: string, periodStart: Date): Promise<boolean> {
    const periodEnd = new Date(Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth() + 1, 1));
    const rows: Array<{ present: boolean }> = await this.runRepo.manager.query(
      `SELECT EXISTS(
         SELECT 1 FROM usage_events
         WHERE org_id = $1 AND occurred_at >= $2 AND occurred_at < $3
       ) AS present`,
      [orgId, periodStart, periodEnd],
    );
    return rows[0]?.present === true;
  }

  /** Usage to pay, of a month that was exported before it was recorded, or that is too old to get an export. The next export carries it, also when its own month had no usage. (D97) */
  private hasLateUsage(orgId: string, periodStart: Date): Promise<boolean> {
    return this.runRepo.manager.transaction((em) => hasLateUsage(em, orgId, periodStart));
  }

  /**
   * Catch-up sweep for BILL-6: enqueue any active org that has events for
   * `periodStart` but no existing billing_export_run row at all.
   * Protects against missed exports if the service was down on the cron day.
   *
   * H48 fix: skip orgs whose clamped billing_export_day_of_month is STILL IN THE
   * FUTURE this month (exportDay > dayUtc).  Orgs whose configured day
   * is today OR has already passed this month are eligible for catch-up — that is
   * the whole point of the sweep (recover a missed export from a prior day).
   *
   * Exact-equality (exportDay === dayUtc) would break recovery: if the service was
   * down on day 10 and today is day 11, the sweep must still recover day-10 orgs.
   * Only future-day orgs (not yet due) must be excluded to prevent premature billing.
   *
   * Double-billing is prevented by the existingOrgIds pre-filter above (same-period
   * rows already present are skipped before we even reach this check) and by
   * enqueueIfMissing's own existing-row short-circuit.
   */
  private async catchUpMissingRows(activeOrgs: Organization[], periodStart: Date, dayUtc: number, daysInCurrentMonth: number, isLastMonth: boolean): Promise<void> {
    // Find active orgs that have NO row for the given period.
    const existingRows = await this.runRepo.find({
      where: { periodStart },
      select: { orgId: true },
    });
    const existingOrgIds = new Set(existingRows.map((r) => r.orgId));

    let caughtUp = 0;
    for (const org of activeOrgs) {
      if (existingOrgIds.has(org.id)) continue;

      // H48: only skip orgs whose configured (clamped) export day hasn't arrived yet
      // this month.  Same-day and past-day orgs are eligible for catch-up recovery.
      const exportDay = Math.min(org.billingExportDayOfMonth, daysInCurrentMonth);
      if (exportDay > dayUtc) continue;

      try {
        const hasEvents = (await this.periodHasEvents(org.id, periodStart)) || (isLastMonth && (await this.hasLateUsage(org.id, periodStart)));
        if (!hasEvents) continue;
        const result = await this.billingExport.enqueueIfMissing(org.id, periodStart);
        if (!result.skipped) {
          caughtUp++;
          this.logger.warn(`token_svc.billing_export.cron catch-up enqueued org=${org.id} period=${periodStart.toISOString()}`);
        }
      } catch (err) {
        this.logger.error(`token_svc.billing_export.cron catch-up org=${org.id} period=${periodStart.toISOString()} error: ${String(err)}`);
      }
    }

    if (caughtUp > 0) {
      this.logger.log(`token_svc.billing_export.cron catch-up total=${caughtUp} period=${periodStart.toISOString()}`);
    }
  }
}
