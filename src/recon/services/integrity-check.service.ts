import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { runAsAdmin } from '../../db/rls/rls-context.js';
import { InjectRepository } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { DataSource, Repository } from 'typeorm';
import { MailService } from '../../notifications/mail.service.js';
import { endOfPeriodUTC, PeriodType } from '../../shared/period.helpers.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { tryAcquireCronLease } from '../../shared/cron-leader.helper.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import { UsageRollup } from '../../usage/entities/usage-rollup.entity.js';

const DEFAULT_RECONCILER_SAMPLE_SIZE = 100;

/**
 * How far back to look for rollup rows when running the integrity check.
 *
 * 400 days guarantees we cover every currently-active period:
 *  - day/week/month → trivially within window
 *  - year → period_start = Jan 1 of current year; worst case mid-December → ~350 days; 400 adds
 *    a safety margin and still keeps the query bounded.
 *
 * The check runs daily (cron 0 4 * * *) against top-N active orgs, so scanning
 * >400 days of stale rollups offers no integrity signal and just adds query load.
 */
const LOOKBACK_DAYS = 400;

/** Only source types that carry a cost are integrity-checked for cost drift.
 *  connector_api rollups track call counts only (total_cost_cents is always 0
 *  by design in connector-usage.service.ts); comparing them against usage_events
 *  cost sums produces guaranteed false drift and must be excluded.
 */
const COST_BEARING_SOURCE_TYPES = ['llm'] as const;

interface DriftFinding {
  orgId: string;
  periodType: PeriodType;
  periodStart: Date;
  rollupCents: bigint;
  eventSumCents: bigint;
}

/** Shape of each row returned by the grouped usage_events cost query. */
interface PeriodCostRow {
  period_type: string;
  period_start: Date;
  event_sum: string | null;
}

/**
 * Single source of truth for the map key used when correlating grouped SQL
 * results back to in-memory rollup rows.  Both the map-insert site and the
 * lookup site MUST call this function — never inline the template string.
 */
const periodKey = (periodType: string, periodStart: Date): string => `${periodType}|${periodStart.toISOString()}`;

@Injectable()
export class IntegrityCheckService {
  private readonly logger = new Logger(IntegrityCheckService.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @InjectRepository(UsageRollup) private readonly rollupRepo: Repository<UsageRollup>,
    private readonly ds: DataSource,
    private readonly mail: MailService,
  ) {}

  @Cron('0 4 * * *') // 04:00 UTC daily
  async run(): Promise<{ sampled: number; drifts: number }> {
    // Leader election: only one replica runs the daily integrity check.
    // TTL = 2 h (exceeds the 24 h cron period; any pod that wins holds the
    // lease for 2 h, well past the expected run duration of ~minutes).
    if (!(await tryAcquireCronLease(this.redis, 'integrity-check', 2 * 60 * 60 * 1000, this.logger))) {
      this.logger.log('token_svc.recon.integrity_check leader=false skip');
      return { sampled: 0, drifts: 0 };
    }
    return runAsAdmin(async () => {
    // BILL-18: align default to 100 (matches startup-reconciler.service.ts and the
    // env.validation.ts comment).
    const sampleSize = parsePositiveIntEnv('RECONCILER_SAMPLE_SIZE', DEFAULT_RECONCILER_SAMPLE_SIZE);

    // Top N orgs by event count in the last 24h.
    const topOrgs: Array<{ org_id: string }> = await this.ds.query(
      `SELECT org_id FROM usage_events
       WHERE occurred_at >= now() - interval '24 hours'
       GROUP BY org_id
       ORDER BY count(*) DESC
       LIMIT $1`,
      [sampleSize],
    );
    if (topOrgs.length === 0) return { sampled: 0, drifts: 0 };

    const findings: DriftFinding[] = [];
    for (const { org_id: orgId } of topOrgs) {
      // ARJ-3: restrict to cost-bearing source types only (excludes connector_api).
      // ARJ-4: bound to LOOKBACK_DAYS so we do not load an unbounded history of rollup rows.
      const rollups = await this.rollupRepo
        .createQueryBuilder('r')
        .where('r.orgId = :orgId', { orgId })
        .andWhere('r.sourceType IN (:...sourceTypes)', { sourceTypes: COST_BEARING_SOURCE_TYPES })
        .andWhere('r.periodStart >= now() - :lookback::interval', { lookback: `${LOOKBACK_DAYS} days` })
        .getMany();

      if (rollups.length === 0) continue;

      // ARJ-4: Single grouped query — fetches SUM(cost_cents) for every
      // (period_type, period_start) combination in one round-trip instead of N.
      //
      // We compute period_end per-row inside SQL by advancing period_start
      // according to period_type. This avoids the N+1 of calling endOfPeriodUTC
      // + a separate query per rollup row.
      const periodCostRows: PeriodCostRow[] = await this.ds.query(
        `SELECT
           r.period_type,
           r.period_start,
           COALESCE(SUM(e.cost_cents), 0)::text AS event_sum
         FROM (
           SELECT DISTINCT period_type, period_start
           FROM usage_rollups
           WHERE org_id = $1
             AND source_type = ANY($2)
             AND period_start >= now() - $3::interval
         ) r
         LEFT JOIN usage_events e
           ON  e.org_id = $1
           AND e.occurred_at >= r.period_start
           AND e.occurred_at < (
             CASE r.period_type
               WHEN 'day'   THEN r.period_start + interval '1 day'
               WHEN 'week'  THEN r.period_start + interval '7 days'
               WHEN 'month' THEN r.period_start + interval '1 month'
               WHEN 'year'  THEN r.period_start + interval '1 year'
               -- No ELSE needed: period_type is enum-constrained at the DB level;
               -- an unmatched value would yield NULL here, making occurred_at < NULL
               -- false for every row, so that period would correctly show 0 events
               -- rather than silently dropping or double-counting events.
             END
           )
         GROUP BY r.period_type, r.period_start`,
        [orgId, COST_BEARING_SOURCE_TYPES, `${LOOKBACK_DAYS} days`],
      );

      // Build a lookup map: periodKey(periodType, periodStart) → eventSumCents
      const eventSumMap = new Map<string, bigint>();
      for (const row of periodCostRows) {
        eventSumMap.set(periodKey(row.period_type, new Date(row.period_start)), BigInt(row.event_sum ?? '0'));
      }

      for (const r of rollups) {
        const key = periodKey(r.periodType, r.periodStart);
        // Fall back to recomputing period_end the old way if a period somehow
        // doesn't appear in the grouped result (shouldn't happen, but be safe).
        const eventSumCents =
          eventSumMap.get(key) ??
          (() => {
            const periodEnd = endOfPeriodUTC(r.periodType, r.periodStart);
            this.logger.warn(`integrity-check: no grouped result for orgId=${orgId} key=${key}; ` + `periodEnd=${periodEnd.toISOString()} — treating event sum as 0`);
            return 0n;
          })();

        if (r.totalCostCents !== eventSumCents) {
          findings.push({
            orgId,
            periodType: r.periodType,
            periodStart: r.periodStart,
            rollupCents: r.totalCostCents,
            eventSumCents,
          });
        }
      }
    }

    if (findings.length > 0) {
      this.logger.warn(
        `token_svc.integrity_check.drifts count=${findings.length} ` +
          JSON.stringify(
            findings.map((f) => ({
              ...f,
              periodStart: f.periodStart.toISOString(),
              rollupCents: f.rollupCents.toString(),
              eventSumCents: f.eventSumCents.toString(),
            })),
          ),
      );
      await this.alertOps(findings);
    }
    return { sampled: topOrgs.length, drifts: findings.length };
    });
  }

  private async alertOps(findings: DriftFinding[]): Promise<void> {
    const recipientsEnv = process.env.OPS_INTEGRITY_RECIPIENTS;
    if (!recipientsEnv) return;
    const recipients = recipientsEnv
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (recipients.length === 0) return;

    const subject = `[token-svc] integrity drift: ${findings.length} mismatch(es)`;
    const body = findings.map((f) => `org=${f.orgId} period=${f.periodType} start=${f.periodStart.toISOString()} ` + `rollup=${f.rollupCents}¢ events=${f.eventSumCents}¢`).join('\n');

    for (const to of recipients) {
      try {
        await this.mail.send({ to, subject, body });
      } catch (err) {
        this.logger.warn(`integrity-check ops mail failed for ${to}: ${String(err)}`);
      }
    }
  }
}
