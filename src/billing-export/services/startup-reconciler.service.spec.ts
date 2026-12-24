import { JOB_NAMES } from '../../jobs/queue.constants.js';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { StartupReconcilerService } from './startup-reconciler.service.js';

function makeRun(id: string, overrides: Partial<BillingExportRun> = {}): BillingExportRun {
  return {
    id,
    orgId: `org-${id}`,
    periodStart: new Date('2026-04-01T00:00:00.000Z'),
    periodEnd: new Date('2026-05-01T00:00:00.000Z'),
    // A fully-built row always carries a non-empty payload_hash; the reconciler
    // only re-enqueues these (billingdeliv-1-1).
    payloadHash: `hash-${id}`,
    ...overrides,
  } as BillingExportRun;
}

describe('StartupReconcilerService', () => {
  let runRepo: { find: jest.Mock };
  let queue: { add: jest.Mock; getJob: jest.Mock };
  // Mock redis: set always returns 'OK' so the startup leader lease is acquired.
  const redis = { set: jest.fn().mockResolvedValue('OK') };

  beforeEach(() => {
    runRepo = { find: jest.fn() };
    queue = { add: jest.fn().mockResolvedValue(undefined), getJob: jest.fn().mockResolvedValue(undefined) };
    delete process.env.RECONCILER_SAMPLE_SIZE;
  });

  it('re-enqueues a deliver-billing job for every stale pending run', async () => {
    runRepo.find.mockResolvedValue([makeRun('a'), makeRun('b')]);
    const svc = new StartupReconcilerService(redis as never, runRepo as never, queue as never);

    const count = await svc.reconcile();

    expect(count).toBe(2);
    expect(queue.add).toHaveBeenCalledTimes(2);
    expect(queue.add).toHaveBeenCalledWith(JOB_NAMES.DELIVER_BILLING, expect.objectContaining({ exportRunId: 'a', orgId: 'org-a' }), expect.any(Object));
  });

  // billingdeliv-1-1 (defense-in-depth): rows with an empty payload_hash never
  // finished building — they must be rebuilt via manual re-run, not redelivered
  // (deliver() refuses them). The reconciler skips them and re-enqueues only the
  // fully-built rows.
  it('skips empty-payload_hash rows and re-enqueues only fully-built ones', async () => {
    runRepo.find.mockResolvedValue([makeRun('built'), makeRun('unbuilt', { payloadHash: '' })]);
    const svc = new StartupReconcilerService(redis as never, runRepo as never, queue as never);

    const count = await svc.reconcile();

    expect(count).toBe(1);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(JOB_NAMES.DELIVER_BILLING, expect.objectContaining({ exportRunId: 'built' }), expect.any(Object));
  });

  it('returns 0 and enqueues nothing when every stale row is unbuilt (empty hash)', async () => {
    runRepo.find.mockResolvedValue([makeRun('a', { payloadHash: '' }), makeRun('b', { payloadHash: '' })]);
    const svc = new StartupReconcilerService(redis as never, runRepo as never, queue as never);

    const count = await svc.reconcile();

    expect(count).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('queries only stale pending rows and caps at RECONCILER_SAMPLE_SIZE', async () => {
    process.env.RECONCILER_SAMPLE_SIZE = '5';
    runRepo.find.mockResolvedValue([]);
    const svc = new StartupReconcilerService(redis as never, runRepo as never, queue as never);

    await svc.reconcile();

    expect(runRepo.find).toHaveBeenCalledTimes(1);
    const findCall = runRepo.find.mock.calls[0] as unknown[];
    const findArg = findCall[0] as { where?: { status?: string }; take?: number };
    expect(findArg.where?.status).toBe('pending');
    expect(findArg.take).toBe(5);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('defaults the sample-size cap to 100 when env is unset or invalid', async () => {
    process.env.RECONCILER_SAMPLE_SIZE = 'not-a-number';
    runRepo.find.mockResolvedValue([]);
    const svc = new StartupReconcilerService(redis as never, runRepo as never, queue as never);

    await svc.reconcile();

    expect(runRepo.find).toHaveBeenCalledWith(expect.objectContaining({ take: 100 }));
  });

  it('runs the sweep at application bootstrap', async () => {
    runRepo.find.mockResolvedValue([]);
    const svc = new StartupReconcilerService(redis as never, runRepo as never, queue as never);
    const spy = jest.spyOn(svc, 'reconcile');

    await svc.onApplicationBootstrap();

    expect(spy).toHaveBeenCalledTimes(1);
  });

  // BILL-17: deterministic jobId prevents double-POST if original job recovered.
  it('BILL-17: re-enqueues with deterministic jobId billing-deliver|orgId|periodStartISO', async () => {
    const run = makeRun('x');
    runRepo.find.mockResolvedValue([run]);
    const svc = new StartupReconcilerService(redis as never, runRepo as never, queue as never);

    await svc.reconcile();

    expect(queue.add).toHaveBeenCalledTimes(1);
    const [, , opts] = queue.add.mock.calls[0] as [string, unknown, { jobId?: string }];
    const expectedJobId = `billing-deliver|${run.orgId}|${run.periodStart.toISOString()}`;
    expect(opts.jobId).toBe(expectedJobId);
    // Must use | as the field separator (not : which BullMQ treats specially in some contexts).
    expect(opts.jobId).toMatch(/^billing-deliver\|[^|]+\|/);
  });

  it('BILL-17: each stale run gets its own distinct deterministic jobId', async () => {
    const runA = makeRun('a');
    const runB = makeRun('b');
    runRepo.find.mockResolvedValue([runA, runB]);
    const svc = new StartupReconcilerService(redis as never, runRepo as never, queue as never);

    await svc.reconcile();

    expect(queue.add).toHaveBeenCalledTimes(2);
    const jobIds = queue.add.mock.calls.map((c: unknown[]) => (c[2] as { jobId?: string }).jobId);
    expect(jobIds[0]).not.toBe(jobIds[1]);
    // Both must follow the deterministic pattern with | separator (not : as key separator).
    for (const id of jobIds) {
      expect(id).toMatch(/^billing-deliver\|/);
      // The prefix and separator must use | — not a bare `:` as the field separator.
      expect(id).toMatch(/^billing-deliver\|[^|]+\|/);
    }
  });
});
