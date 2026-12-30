import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { WebhookEventTypeENUM, type MeterCapWindowENUM } from '@redbricksoftware/token-svc-sdk/types';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { runAsAdmin } from '../../db/rls/rls-context.js';
import type { DeliverMeterAlertJob, EvaluateMeterThresholdsJob } from '../../jobs/job-payloads.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import { MeterCapService } from '../../meters/services/meter-cap.service.js';
import { tryAcquireCronLease } from '../../shared/cron-leader.helper.js';
import { clearFailedJobForRequeue } from '../../shared/reconcile-requeue.helper.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { takeUndelivered } from '../shared/undelivered.js';

const DELIVER_METER_ALERT_OPTIONS = {
  attempts: 6,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: 1000,
  removeOnFail: 1000,
} as const;

interface MeterFire {
  thresholdKind: string;
  eventType:
    | WebhookEventTypeENUM.METER_THRESHOLD_REACHED
    | WebhookEventTypeENUM.METER_SOFT_CAP_REACHED
    | WebhookEventTypeENUM.METER_HARD_CAP_REACHED;
  limitMicro: bigint;
  percent?: number;
}

interface UndeliveredMeterStateRow {
  org_id: string;
  cap_id: string;
  window_key: string;
  threshold_kind: string;
  meter_slug: string;
  used_micro: string;
  limit_micro: string;
}

interface CapRow {
  id: string;
  window: MeterCapWindowENUM;
  dimension_key: string | null;
  dimension_value: string | null;
}

/** The inverse of the kinds that evaluate() stores. */
function classifyThresholdKind(kind: string): Pick<MeterFire, 'eventType' | 'percent'> {
  if (kind === 'HARD_CAP') return { eventType: WebhookEventTypeENUM.METER_HARD_CAP_REACHED };
  if (kind === 'SOFT_CAP') return { eventType: WebhookEventTypeENUM.METER_SOFT_CAP_REACHED };
  const percent = /^PCT_(\d+)$/.exec(kind)?.[1];
  if (percent) return { eventType: WebhookEventTypeENUM.METER_THRESHOLD_REACHED, percent: Number(percent) };
  throw new Error(`unrecognized meter_alert_state.threshold_kind: ${kind}`);
}

const deliverJobId = (j: Pick<DeliverMeterAlertJob, 'orgId' | 'capId' | 'windowKey' | 'thresholdKind'>): string => `deliver-meter-alert|${j.orgId}|${j.capId}|${j.windowKey}|${j.thresholdKind}`;

@Injectable()
export class MeterThresholdEvaluatorService {
  private readonly logger = new Logger(MeterThresholdEvaluatorService.name);

  constructor(
    private readonly capService: MeterCapService,
    @InjectQueue(QUEUE_NAME) private readonly jobs: Queue,
    private readonly ds: DataSource,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async evaluate(job: EvaluateMeterThresholdsJob): Promise<void> {
    const at = job.occurredAt ? new Date(job.occurredAt) : new Date();
    const safeAt = Number.isNaN(at.getTime()) ? new Date() : at;
    const evaluations = await this.capService.evaluateCapsForEvent(
      job.orgId,
      job.meterSlug,
      { additionalQuantity: '0', dimensions: job.dimensions },
      safeAt,
    );
    if (evaluations.length === 0) return;

    for (const ev of evaluations) {
      const fires: MeterFire[] = [];
      for (const pct of ev.breachedThresholds) {
        if (ev.thresholdLimitMicro !== null) {
          fires.push({
            thresholdKind: `PCT_${pct}`,
            eventType: WebhookEventTypeENUM.METER_THRESHOLD_REACHED,
            limitMicro: ev.thresholdLimitMicro,
            percent: pct,
          });
        }
      }
      if (ev.softCapExceeded && ev.cap.softCapMicro !== null) {
        fires.push({
          thresholdKind: 'SOFT_CAP',
          eventType: WebhookEventTypeENUM.METER_SOFT_CAP_REACHED,
          limitMicro: ev.cap.softCapMicro,
        });
      }
      if (ev.hardCapExceeded && ev.cap.hardCapMicro !== null) {
        fires.push({
          thresholdKind: 'HARD_CAP',
          eventType: WebhookEventTypeENUM.METER_HARD_CAP_REACHED,
          limitMicro: ev.cap.hardCapMicro,
        });
      }

      for (const f of fires) {
        const inserted: Array<Record<string, unknown>> = await this.ds.query(
          `INSERT INTO meter_alert_state (org_id, cap_id, window_key, threshold_kind, meter_slug, used_micro, limit_micro)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (org_id, cap_id, window_key, threshold_kind) DO NOTHING
           RETURNING 1`,
          [job.orgId, ev.cap.id, ev.windowKey, f.thresholdKind, job.meterSlug, ev.currentUsed.toString(), f.limitMicro.toString()],
        );
        if (inserted.length === 0) continue;

        const payload: DeliverMeterAlertJob = {
          orgId: job.orgId,
          capId: ev.cap.id,
          meterSlug: job.meterSlug,
          window: ev.cap.window,
          windowKey: ev.windowKey,
          thresholdKind: f.thresholdKind,
          eventType: f.eventType,
          dimensionKey: ev.cap.dimensionKey,
          dimensionValue: ev.cap.dimensionValue,
          usedMicro: ev.currentUsed.toString(),
          limitMicro: f.limitMicro.toString(),
          percent: f.percent,
        };
        await this.jobs.add(JOB_NAMES.DELIVER_METER_ALERT, payload, {
          ...DELIVER_METER_ALERT_OPTIONS,
          jobId: deliverJobId(payload),
        });
        this.logger.log(
          `Meter alert fired: org=${job.orgId} meter=${job.meterSlug} cap=${ev.cap.id} window=${ev.windowKey} kind=${f.thresholdKind}`,
        );
      }
    }
  }

  /** The lease ends before the next run, and a failure must not reach the scheduler. */
  @Cron('*/5 * * * *')
  async reconcileUndeliveredCron(): Promise<void> {
    if (!(await tryAcquireCronLease(this.redis, 'meter-alert-reconciler', 4 * 60 * 1000, this.logger))) return;
    try {
      await runAsAdmin(() => this.reconcileUndelivered());
    } catch (err) {
      this.logger.error('reconcileUndeliveredCron failed', err instanceof Error ? err.stack : String(err));
    }
  }

  /**
   * Queues the delivery again of each alert that somebody has not got yet: the mail server was away
   * for longer than the job tried, or the job was lost. The numbers are those of when it fired. A
   * job that is still in the queue stays as it is, because the new one has the same id.
   */
  async reconcileUndelivered(): Promise<void> {
    const rows = await takeUndelivered<UndeliveredMeterStateRow>(this.ds, 'meter_alert_state');
    if (rows.length === 0) return;
    this.logger.log(`reconcileUndelivered: found ${rows.length} meter alert(s) with no delivery`);

    const caps = new Map(
      (await this.ds.query<CapRow[]>(`SELECT id, "window", dimension_key, dimension_value FROM org_meter_caps WHERE id = ANY($1::uuid[])`, [[...new Set(rows.map((r) => r.cap_id))]])).map((c) => [c.id, c]),
    );
    for (const row of rows) {
      try {
        const cap = caps.get(row.cap_id);
        if (!cap) continue; // deleted a moment ago, and the alert with it
        const payload: DeliverMeterAlertJob = {
          orgId: row.org_id,
          capId: row.cap_id,
          meterSlug: row.meter_slug,
          window: cap.window,
          windowKey: row.window_key,
          thresholdKind: row.threshold_kind,
          dimensionKey: cap.dimension_key,
          dimensionValue: cap.dimension_value,
          usedMicro: row.used_micro,
          limitMicro: row.limit_micro,
          ...classifyThresholdKind(row.threshold_kind),
        };
        const jobId = deliverJobId(payload);
        await clearFailedJobForRequeue(this.jobs, jobId); // one that gave up would swallow the new one
        await this.jobs.add(JOB_NAMES.DELIVER_METER_ALERT, payload, { ...DELIVER_METER_ALERT_OPTIONS, jobId });
      } catch (err) {
        this.logger.error('reconcileUndelivered: skipped a meter alert after an error', err instanceof Error ? err.stack : String(err));
      }
    }
  }
}
