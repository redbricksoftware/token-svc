import type { Queue } from 'bullmq';

/**
 * BullMQ's queue.add() with an already-existing jobId is a total no-op with
 * respect to job execution while the job hash key still exists in Redis —
 * verified against BullMQ v5's actual Lua (addStandardJob/handleDuplicatedJob):
 * EXISTS on the job key short-circuits straight to handleDuplicatedJob, which
 * only emits a 'duplicated' event and returns the existing id. It never
 * resets state or re-triggers processing, REGARDLESS of that job's status
 * (waiting, delayed, active, completed, OR failed).
 *
 * DELIVER_ALERT_OPTIONS/DELIVER_CREDIT_ALERT_OPTIONS both set
 * removeOnFail: 1000, so a job that exhausts its 6 retries against a down
 * webhook is retained in 'failed' state rather than deleted — and nothing
 * elsewhere in the alerts/jobs code ever calls job.remove() on it. Without
 * this helper, a reconcile sweep's re-add of that same deterministic jobId
 * silently no-ops forever: the exact multi-hour-outage scenario the
 * reconciler exists to recover from is the one case it could never actually
 * recover, once the underlying job had already exhausted its own retries.
 *
 * Call this immediately before jobs.add() in a reconcile sweep. Waiting/
 * active/delayed/completed jobs are left untouched — re-adding over those is
 * already a harmless no-op (the job's own lifecycle continues, or it already
 * succeeded); only a terminally-failed job blocks a fresh, retryable add.
 */
export async function clearFailedJobForRequeue(queue: Queue, jobId: string): Promise<void> {
  const existing = await queue.getJob(jobId);
  if (existing && (await existing.isFailed())) {
    await existing.remove();
  }
}

/**
 * Same, but also clears a COMPLETED job, for callers that deliberately want the
 * work done again: a billing export the operator re-runs after it was delivered.
 * Waiting, delayed and active jobs stay, since they will still do the work.
 */
export async function clearFinishedJobForRequeue(queue: Queue, jobId: string): Promise<void> {
  const existing = await queue.getJob(jobId);
  if (existing && ((await existing.isFailed()) || (await existing.isCompleted()))) {
    await existing.remove();
  }
}
