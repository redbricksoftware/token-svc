import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { Queue } from 'bullmq';
import { DataSource } from 'typeorm';
import type { DeliverMeterAlertJob, EvaluateMeterThresholdsJob } from '../../jobs/job-payloads.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import { MeterCapService } from '../../meters/services/meter-cap.service.js';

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

@Injectable()
export class MeterThresholdEvaluatorService {
  private readonly logger = new Logger(MeterThresholdEvaluatorService.name);

  constructor(
    private readonly capService: MeterCapService,
    @InjectQueue(QUEUE_NAME) private readonly jobs: Queue,
    private readonly ds: DataSource,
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
          jobId: `deliver-meter-alert|${job.orgId}|${ev.cap.id}|${ev.windowKey}|${f.thresholdKind}`,
        });
        this.logger.log(
          `Meter alert fired: org=${job.orgId} meter=${job.meterSlug} cap=${ev.cap.id} window=${ev.windowKey} kind=${f.thresholdKind}`,
        );
      }
    }
  }
}
