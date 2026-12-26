import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { CreditThresholdEvaluatorService } from '../alerts/services/credit-threshold-evaluator.service.js';
import { CreditAlertDeliveryService } from '../alerts/services/credit-alert-delivery.service.js';
import { MeterThresholdEvaluatorService } from '../alerts/services/meter-threshold-evaluator.service.js';
import { MeterAlertDeliveryService } from '../alerts/services/meter-alert-delivery.service.js';
import { BillingDeliveryService } from '../billing-export/services/billing-delivery.service.js';
import {
  DeliverBillingJob,
  DeliverCreditAlertJob,
  DeliverMeterAlertJob,
  EvaluateCreditThresholdsJob,
  EvaluateMeterThresholdsJob,
} from './job-payloads.js';
import { JOB_NAMES, QUEUE_NAME } from './queue.constants.js';
import { runWithOrg, runWithOrgSubtree } from '../db/rls/rls-context.js';

/**
 * Single dispatcher Processor for the token-svc-jobs queue.
 *
 * Each `@Processor(QUEUE_NAME)` creates a Worker; multiple workers on the same
 * queue load-balance — whichever worker pops the job runs its `process()`. If
 * one worker no-ops on a job-name it didn't recognise, BullMQ marks the job
 * `completed` and the matching service never runs (we hit this exact bug in
 * Plan 2 Dispatch 5). So we keep ONE processor here and route by `job.name`.
 *
 * Plan 3 Dispatch 3 adds DELIVER_BILLING routing to the original alerts-only
 * dispatcher and moves the file out of `alerts/workers/`.
 */
@Processor(QUEUE_NAME, { concurrency: 8 })
export class JobsDispatcher extends WorkerHost {
  private readonly logger = new Logger(JobsDispatcher.name);

  constructor(
    private readonly billingDelivery: BillingDeliveryService,
    private readonly creditEvaluator: CreditThresholdEvaluatorService,
    private readonly creditAlertDelivery: CreditAlertDeliveryService,
    private readonly meterEvaluator: MeterThresholdEvaluatorService,
    private readonly meterAlertDelivery: MeterAlertDeliveryService,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case JOB_NAMES.DELIVER_BILLING: {
        const data = job.data as DeliverBillingJob;
        await runWithOrgSubtree(data.orgId, () =>
          this.billingDelivery.deliver(data, job.attemptsMade + 1),
        );
        return;
      }
      case JOB_NAMES.EVALUATE_CREDIT_THRESHOLDS: {
        const data = job.data as EvaluateCreditThresholdsJob;
        await runWithOrg(data.orgId, () => this.creditEvaluator.evaluate(data));
        return;
      }
      case JOB_NAMES.DELIVER_CREDIT_ALERT: {
        const data = job.data as DeliverCreditAlertJob;
        await runWithOrg(data.orgId, () =>
          this.creditAlertDelivery.deliver(data, job.attemptsMade + 1),
        );
        return;
      }
      case JOB_NAMES.EVALUATE_METER_THRESHOLDS: {
        const data = job.data as EvaluateMeterThresholdsJob;
        await runWithOrg(data.orgId, () => this.meterEvaluator.evaluate(data));
        return;
      }
      case JOB_NAMES.DELIVER_METER_ALERT: {
        const data = job.data as DeliverMeterAlertJob;
        await runWithOrg(data.orgId, () =>
          this.meterAlertDelivery.deliver(data, job.attemptsMade + 1),
        );
        return;
      }
      default:
        // Log a warning so a future job-name typo or renamed constant does not
        // silently vanish. BullMQ marks the job `completed` after process() returns;
        // the warn log surfaces it in ops alerts. (token-svc-16)
        this.logger.warn(`JobsDispatcher: unknown job name '${job.name}' — job will be marked completed and dropped`);
        return;
    }
  }
}
