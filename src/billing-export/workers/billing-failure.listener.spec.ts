import type { Queue } from 'bullmq';
import { BillingFailureListener } from './billing-failure.listener.js';
import { JOB_NAMES } from '../../jobs/queue.constants.js';
import type { BillingDeliveryService } from '../services/billing-delivery.service.js';

/**
 * TOKSVC-TEST-003: BillingFailureListener.onFailed has the same gating logic
 * as AlertFailureListener and the same crash-on-rejection defect
 * (TOKSVC-BUG-007) — see alert-failure.listener.spec.ts for the shared
 * rationale.
 */
describe('BillingFailureListener', () => {
  function makeListener(getJobImpl: jest.Mock, recordFailureImpl: jest.Mock) {
    const queue = { getJob: getJobImpl } as unknown as Queue;
    const delivery = { recordFailure: recordFailureImpl } as unknown as BillingDeliveryService;
    return new BillingFailureListener(queue, delivery);
  }

  it('getJob returns null → no throw, recordFailure not called', async () => {
    const getJob = jest.fn().mockResolvedValue(null);
    const recordFailure = jest.fn();
    const listener = makeListener(getJob, recordFailure);

    await expect(listener.onFailed({ jobId: 'missing', failedReason: 'boom' })).resolves.toBeUndefined();
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it('job.name does not match DELIVER_BILLING → ignored', async () => {
    const getJob = jest.fn().mockResolvedValue({ name: 'some-other-job', opts: { attempts: 3 }, attemptsMade: 3, data: {} });
    const recordFailure = jest.fn();
    const listener = makeListener(getJob, recordFailure);

    await listener.onFailed({ jobId: 'j1', failedReason: 'boom' });
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it('attemptsMade < max → recordFailure NOT called (retries remain)', async () => {
    const getJob = jest.fn().mockResolvedValue({ name: JOB_NAMES.DELIVER_BILLING, opts: { attempts: 5 }, attemptsMade: 2, data: {} });
    const recordFailure = jest.fn();
    const listener = makeListener(getJob, recordFailure);

    await listener.onFailed({ jobId: 'j1', failedReason: 'transient' });
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it('attemptsMade == max → recordFailure called with job.data, attemptsMade, and failedReason', async () => {
    const jobData = { exportRunId: 'run-1', orgId: 'org-1', periodStart: '2026-01-01', periodEnd: '2026-02-01' };
    const getJob = jest.fn().mockResolvedValue({ name: JOB_NAMES.DELIVER_BILLING, opts: { attempts: 5 }, attemptsMade: 5, data: jobData });
    const recordFailure = jest.fn().mockResolvedValue(undefined);
    const listener = makeListener(getJob, recordFailure);

    await listener.onFailed({ jobId: 'j1', failedReason: 'exhausted' });
    expect(recordFailure).toHaveBeenCalledWith(jobData, 5, 'exhausted');
  });

  // TOKSVC-BUG-007 regression: identical crash-on-rejection defect as
  // AlertFailureListener (TOKSVC-BUG-002) — a throw here must never escape.
  it('a throw from queue.getJob is caught and does not propagate', async () => {
    const getJob = jest.fn().mockRejectedValue(new Error('redis blip'));
    const recordFailure = jest.fn();
    const listener = makeListener(getJob, recordFailure);

    await expect(listener.onFailed({ jobId: 'j1', failedReason: 'boom' })).resolves.toBeUndefined();
  });

  it('a throw from delivery.recordFailure is caught and does not propagate', async () => {
    const getJob = jest.fn().mockResolvedValue({ name: JOB_NAMES.DELIVER_BILLING, opts: { attempts: 1 }, attemptsMade: 1, data: {} });
    const recordFailure = jest.fn().mockRejectedValue(new Error('db down'));
    const listener = makeListener(getJob, recordFailure);

    await expect(listener.onFailed({ jobId: 'j1', failedReason: 'boom' })).resolves.toBeUndefined();
  });
});
