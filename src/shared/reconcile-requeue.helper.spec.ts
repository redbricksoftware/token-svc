import type { Job, Queue } from 'bullmq';
import { clearFailedJobForRequeue } from './reconcile-requeue.helper.js';

/**
 * TOKSVC review follow-up (both reconciler failed-job dedup hole):
 * queue.add() with an existing jobId is a total BullMQ no-op while the job
 * hash exists in Redis — including a job sitting in 'failed' state
 * (removeOnFail retains it). clearFailedJobForRequeue must remove ONLY a
 * terminally-failed job with that id before the caller re-adds; every other
 * state (or no existing job) must be left untouched.
 */
describe('clearFailedJobForRequeue', () => {
  function makeJob(isFailed: boolean) {
    const remove = jest.fn().mockResolvedValue(undefined);
    const job = { isFailed: jest.fn().mockResolvedValue(isFailed), remove } as unknown as Job;
    return { job, remove };
  }

  it('removes the existing job when it is in failed state', async () => {
    const { job, remove } = makeJob(true);
    const getJob = jest.fn().mockResolvedValue(job);
    const queue = { getJob } as unknown as Queue;

    await clearFailedJobForRequeue(queue, 'deliver-credit-alert|org-1|2026-07|PCT_80');

    expect(getJob).toHaveBeenCalledWith('deliver-credit-alert|org-1|2026-07|PCT_80');
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('does NOT remove the existing job when it is not in failed state (waiting/active/delayed/completed)', async () => {
    const { job, remove } = makeJob(false);
    const getJob = jest.fn().mockResolvedValue(job);
    const queue = { getJob } as unknown as Queue;

    await clearFailedJobForRequeue(queue, 'deliver-credit-alert|org-1|2026-07|PCT_80');

    expect(remove).not.toHaveBeenCalled();
  });

  it('is a no-op when no job with that id exists', async () => {
    const getJob = jest.fn().mockResolvedValue(undefined);
    const queue = { getJob } as unknown as Queue;

    await expect(clearFailedJobForRequeue(queue, 'deliver-credit-alert|org-1|2026-07|PCT_80')).resolves.toBeUndefined();
  });
});
