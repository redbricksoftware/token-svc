import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { runAsAdmin } from '../../db/rls/rls-context.js';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { LessThan, Repository } from 'typeorm';
import { DeliverBillingJob } from '../../jobs/job-payloads.js';
import { JOB_NAMES, QUEUE_NAME } from '../../jobs/queue.constants.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { tryAcquireCronLease } from '../../shared/cron-leader.helper.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import { clearFinishedJobForRequeue } from '../../shared/reconcile-requeue.helper.js';
import { deliveryJobId } from './billing-export.service.js';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';

const DEFAULT_RECONCILER_SAMPLE_SIZE = 100;

/**
 * Boot-time reconciler for orphaned billing-export runs.
 *
 * A process death between "started delivery" and "wrote terminal status"
 * leaves a `billing_export_runs` row pinned at `pending` forever — no worker
 * ever picks it up again because the original BullMQ job was lost with the
 * crashed process. At every boot this service sweeps `pending` rows older than
 * STALE_MS and re-enqueues a `deliver-billing` job for each, capped at
 * RECONCILER_SAMPLE_SIZE so a large backlog cannot blow up boot.
 *
 * Reference pattern: eval-svc `StartupReconciler` (OnApplicationBootstrap).
 */
@Injectable()
export class StartupReconcilerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(StartupReconcilerService.name);

  /** Only sweep rows older than this — younger `pending` rows may be in flight. */
  private static readonly STALE_MS = 5 * 60 * 1000;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @InjectRepository(BillingExportRun) private readonly runRepo: Repository<BillingExportRun>,
    @InjectQueue(QUEUE_NAME) private readonly jobs: Queue,
  ) {}

  private get sampleSize(): number {
    return parsePositiveIntEnv('RECONCILER_SAMPLE_SIZE', DEFAULT_RECONCILER_SAMPLE_SIZE);
  }

  async onApplicationBootstrap(): Promise<void> {
    // Leader election: only the first-booted pod runs the startup sweep.
    // TTL = 10 min — enough time to complete the sweep; subsequent replicas
    // that boot within this window skip the redundant re-enqueue.
    if (!(await tryAcquireCronLease(this.redis, 'startup-reconciler', 10 * 60 * 1000, this.logger))) {
      this.logger.log('token_svc.billing_export.reconciler leader=false skip');
      return;
    }
    await runAsAdmin(() => this.reconcile());
  }

  /** Re-enqueue stale `pending` runs. Returns the count re-enqueued. */
  async reconcile(): Promise<number> {
    const cutoff = new Date(Date.now() - StartupReconcilerService.STALE_MS);
    const candidates = await this.runRepo.find({
      where: { status: 'pending', createdAt: LessThan(cutoff) },
      order: { createdAt: 'ASC' },
      take: this.sampleSize,
    });

    // billingdeliv-1-1 (defense-in-depth): a `pending` row whose payload_hash is
    // still '' never finished BUILDING — it crashed between the INSERT (which
    // seeds payload_hash='') and the hash UPDATE. That is a lost BUILD, not a
    // lost DELIVERY, so re-enqueueing a deliver job is wrong: deliver() now
    // refuses such a row (HASH_INTEGRITY), so re-enqueueing would only burn the
    // full retry budget before failing. Recovery is a fresh manual re-run (which
    // recomputes totals + hash), not redelivery. Skip + warn for ops visibility.
    const stale = candidates.filter((run) => run.payloadHash);
    const unbuilt = candidates.length - stale.length;
    if (unbuilt > 0) {
      this.logger.warn(`token_svc.billing_export.reconciler skipped_unbuilt=${unbuilt} (empty payload_hash — needs manual re-run, not redelivery)`);
    }

    if (stale.length === 0) {
      this.logger.log('token_svc.billing_export.reconciler stale=0');
      return 0;
    }

    for (const run of stale) {
      const periodStartISO = run.periodStart.toISOString();
      const jobData: DeliverBillingJob = {
        exportRunId: run.id,
        orgId: run.orgId,
        periodStart: periodStartISO,
        periodEnd: run.periodEnd.toISOString(),
      };
      // BILL-17: the same deterministic jobId as BillingExportService.claimAndEnqueue,
      // so a job that is still queued is not duplicated. A finished one that BullMQ
      // retains would swallow this add(), so it is removed first.
      const jobId = deliveryJobId(run.orgId, run.periodStart);
      await clearFinishedJobForRequeue(this.jobs, jobId);
      await this.jobs.add(JOB_NAMES.DELIVER_BILLING, jobData, {
        jobId,
        attempts: 10,
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: 1000,
        removeOnFail: 1000,
      });
    }

    this.logger.log(`token_svc.billing_export.reconciler re-enqueued=${stale.length} cap=${this.sampleSize}`);
    return stale.length;
  }
}
