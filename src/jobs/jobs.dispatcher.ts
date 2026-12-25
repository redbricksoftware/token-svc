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
      case JOB_NAMES.DELIVER_BILLING:
        // attemptsMade is the count of PRIOR failed attempts (0 on first run), so
        // the current attempt number is attemptsMade + 1 (billingdeliv-1-4, same
        // convention as DELIVER_CREDIT_ALERT below). Threaded into deliver() so
        // the delivered row records the authoritative attempt count.
        await this.billingDelivery.deliver(job.data as DeliverBillingJob, job.attemptsMade + 1);
        return;
      case JOB_NAMES.EVALUATE_CREDIT_THRESHOLDS:
        await this.creditEvaluator.evaluate(job.data as EvaluateCreditThresholdsJob);
        return;
      case JOB_NAMES.DELIVER_CREDIT_ALERT:
        // attemptsMade is the count of PRIOR failed attempts (0 on first run), so
        // the current attempt number is attemptsMade + 1 (token-svc-01-F6, same
        // convention the retired cents DELIVER_ALERT used).
        await this.creditAlertDelivery.deliver(job.data as DeliverCreditAlertJob, job.attemptsMade + 1);
        return;
      case JOB_NAMES.EVALUATE_METER_THRESHOLDS:
        await this.meterEvaluator.evaluate(job.data as EvaluateMeterThresholdsJob);
        return;
      case JOB_NAMES.DELIVER_METER_ALERT:
        await this.meterAlertDelivery.deliver(job.data as DeliverMeterAlertJob, job.attemptsMade + 1);
        return;
      default:
        // Log a warning so a future job-name typo or renamed constant does not
        // silently vanish. BullMQ marks the job `completed` after process() returns;
        // the warn log surfaces it in ops alerts. (token-svc-16)
        this.logger.warn(`JobsDispatcher: unknown job name '${job.name}' — job will be marked completed and dropped`);
        return;
    }
  }
}
