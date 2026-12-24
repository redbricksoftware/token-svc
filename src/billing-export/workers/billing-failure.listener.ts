import { InjectQueue, OnQueueEvent, QueueEventsHost, QueueEventsListener } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { DeliverBillingJob } from '../../jobs/job-payloads.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import { BillingDeliveryService } from '../services/billing-delivery.service.js';

/**
 * Listens to terminal `failed` queue events and marks the billing_export_runs
 * row failed when a `deliver-billing` job has exhausted its retry budget.
 * Successful deliveries are persisted inline by BillingDeliveryService.deliver();
 * this listener is the only path that writes `status='failed'` rows + ops mail.
 */
@QueueEventsListener(QUEUE_NAME)
export class BillingFailureListener extends QueueEventsHost {
  private readonly logger = new Logger(BillingFailureListener.name);

  constructor(
    @InjectQueue(QUEUE_NAME) private readonly queue: Queue,
    private readonly delivery: BillingDeliveryService,
  ) {
    super();
  }

  @OnQueueEvent('failed')
  async onFailed({ jobId, failedReason }: { jobId: string; failedReason: string }): Promise<void> {
    // TOKSVC-BUG-007: same crash-on-rejection defect as AlertFailureListener —
    // @nestjs/bullmq wires this as a raw EventEmitter listener, so an
    // unhandled rejection here (e.g. a transient DB error inside
    // recordFailure's two reads/writes + mail send) becomes a process-level
    // unhandledRejection, and process-guards.ts exits(1) on it. Never let this
    // failure-LOGGING side path crash the service.
    try {
      const job = await this.queue.getJob(jobId);
      if (!job || job.name !== JOB_NAMES.DELIVER_BILLING) return;
      const max = job.opts.attempts ?? 1;
      if (job.attemptsMade >= max) {
        await this.delivery.recordFailure(job.data as DeliverBillingJob, job.attemptsMade, failedReason);
      }
    } catch (err) {
      this.logger.error(`BillingFailureListener.onFailed failed for jobId=${jobId}: ${err instanceof Error ? err.stack : String(err)}`);
    }
  }
}
