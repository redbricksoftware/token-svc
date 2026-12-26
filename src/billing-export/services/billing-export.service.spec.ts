import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { DataSource, EntityManager, Repository } from 'typeorm';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { JOB_NAMES } from '../../jobs/queue.constants.js';
import { encodeCursor } from '../../shared/opaque-cursor.helper.js';
import { BillingExportService, deliveryJobId } from './billing-export.service.js';

function makeRun(overrides: Partial<BillingExportRun> = {}): BillingExportRun {
  const now = new Date('2025-01-15T00:00:00.000Z');
  return {
    id: '11111111-1111-4111-8111-111111111111',
    orgId: '22222222-2222-4222-8222-222222222222',
    periodStart: new Date('2024-12-01T00:00:00.000Z'),
    periodEnd: new Date('2025-01-01T00:00:00.000Z'),
    totalCostCents: 1234n,
    eventCount: 5n,
    breakdownJson: [{ modelId: 'm1', modelName: 'gpt-4', inputTokens: '100', outputTokens: '50', totalCostCents: '1234', eventCount: '5', unknownCostEventCount: '0' }],
    lateJson: [],
    notBilledJson: { totalCostCents: '0', eventCount: '0', breakdownByModel: [] },
    status: 'failed',
    attempts: 1,
    lastError: 'err',
    deliveredAt: null,
    payloadHash: 'hash',
    builtHash: 'hash',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as BillingExportRun;
}

describe('BillingExportService', () => {
  function setup(opts: {
    existingRun?: BillingExportRun | null;
    org?: Partial<Organization> | null;
    jobState?: string | null;
    insertResult?: Array<{ id: string }>;
    resetResult?: [unknown[], number];
    storedRunAfterReset?: BillingExportRun;
    listRows?: BillingExportRun[];
    onQuery?: (sql: string, params?: unknown[]) => unknown;
  } = {}) {
    const qb = {
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue(opts.listRows ?? []),
    };

    const runRepo = {
      findOne: jest.fn().mockResolvedValue(opts.existingRun ?? null),
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    } as unknown as Repository<BillingExportRun>;

    const orgRepo = {
      findOne: jest.fn().mockResolvedValue(
        opts.org === undefined ? { id: '22222222-2222-4222-8222-222222222222', currency: 'USD' } : opts.org,
      ),
    } as unknown as Repository<Organization>;

    const em = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        if (opts.onQuery) {
          const custom = opts.onQuery(sql, params);
          if (custom !== undefined) return custom;
        }
        if (sql.includes('INSERT INTO billing_export_runs')) {
          return opts.insertResult ?? [{ id: 'run-new' }];
        }
        if (sql.includes('UPDATE billing_export_runs') && sql.includes("status = 'pending'")) {
          return opts.resetResult ?? [[{ id: opts.existingRun?.id ?? 'run-1' }], 1];
        }
        if (sql.includes('UPDATE usage_events') || sql.includes('late_usage')) {
          return [];
        }
        if (sql.includes('GROUP BY') || sql.includes('breakdown') || sql.includes('SUM(')) {
          return [];
        }
        return [];
      }),
      getRepository: jest.fn(() => ({
        findOneByOrFail: jest.fn().mockResolvedValue(opts.storedRunAfterReset ?? opts.existingRun ?? makeRun()),
      })),
    } as unknown as EntityManager;

    const ds = {
      transaction: jest.fn(async (fn: (m: EntityManager) => Promise<unknown>) => fn(em)),
    } as unknown as DataSource;

    const jobs = {
      getJobState: jest.fn().mockResolvedValue(opts.jobState ?? 'completed'),
      getJob: jest.fn().mockResolvedValue(null),
      add: jest.fn().mockResolvedValue({ id: 'job-1' }),
    } as unknown as Queue;

    const svc = new BillingExportService(runRepo, orgRepo, ds, jobs);
    return { svc, runRepo, orgRepo, em, ds, jobs, qb };
  }

  it('deliveryJobId formats with pipe separator', () => {
    const d = new Date('2025-01-01T00:00:00.000Z');
    expect(deliveryJobId('org-1', d)).toBe('billing-deliver|org-1|2025-01-01T00:00:00.000Z');
  });

  it('enqueueIfMissing skips when row already exists', async () => {
    const { svc, jobs } = setup({ existingRun: makeRun() });
    const res = await svc.enqueueIfMissing('org-1', new Date('2024-12-01T00:00:00.000Z'));
    expect(res).toEqual({ skipped: true });
    expect(jobs.add).not.toHaveBeenCalled();
  });

  it('enqueueIfMissing creates run and enqueues delivery when missing', async () => {
    const { svc, jobs } = setup({ existingRun: null });
    const period = new Date('2024-12-01T00:00:00.000Z');
    const res = await svc.enqueueIfMissing('22222222-2222-4222-8222-222222222222', period);
    expect(res).toEqual({ skipped: false, runId: 'run-new' });
    expect(jobs.add).toHaveBeenCalledWith(
      JOB_NAMES.DELIVER_BILLING,
      expect.objectContaining({ exportRunId: 'run-new', periodStart: period.toISOString() }),
      expect.objectContaining({ jobId: deliveryJobId('22222222-2222-4222-8222-222222222222', period) }),
    );
  });

  it('enqueueIfMissing returns skipped when concurrent INSERT hits ON CONFLICT', async () => {
    const { svc, jobs } = setup({ existingRun: null, insertResult: [] });
    const res = await svc.enqueueIfMissing('22222222-2222-4222-8222-222222222222', new Date('2024-12-01T00:00:00.000Z'));
    expect(res).toEqual({ skipped: true });
    expect(jobs.add).not.toHaveBeenCalled();
  });

  it('enqueueIfMissing throws 404 when org does not exist', async () => {
    const { svc } = setup({ existingRun: null, org: null });
    await expect(svc.enqueueIfMissing('missing', new Date('2024-12-01T00:00:00.000Z'))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('enqueueRerun rejects current or future month', async () => {
    const { svc } = setup();
    const cur = svc.currentMonthStart();
    await expect(svc.enqueueRerun('org-1', cur)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('enqueueRerun rejects fresh pending row within stale window', async () => {
    const { svc } = setup({
      existingRun: makeRun({ status: 'pending', updatedAt: new Date(Date.now() - 10_000) }),
    });
    await expect(svc.enqueueRerun('org-1', new Date('2024-12-01T00:00:00.000Z'))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('enqueueRerun rejects when BullMQ job is active', async () => {
    const { svc } = setup({ existingRun: makeRun({ status: 'failed' }), jobState: 'active' });
    await expect(svc.enqueueRerun('org-1', new Date('2024-12-01T00:00:00.000Z'))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('enqueueRerun resets stale pending/failed row and re-enqueues delivery', async () => {
    const existing = makeRun({ status: 'pending', updatedAt: new Date(Date.now() - 10 * 60_000) });
    const { svc, jobs } = setup({ existingRun: existing, storedRunAfterReset: existing });
    const runId = await svc.enqueueRerun(existing.orgId, new Date('2024-12-01T00:00:00.000Z'));
    expect(runId).toBe(existing.id);
    expect(jobs.add).toHaveBeenCalledTimes(1);
  });

  it('enqueueRerun recomputes breakdownJson when old run has null breakdownJson', async () => {
    const existing = makeRun({ status: 'failed', breakdownJson: null });
    const { svc, em } = setup({ existingRun: existing, storedRunAfterReset: existing });
    const runId = await svc.enqueueRerun(existing.orgId, new Date('2024-12-01T00:00:00.000Z'));
    expect(runId).toBe(existing.id);
    expect(em.query).toHaveBeenCalledWith(expect.stringContaining('SET breakdown_json ='), expect.any(Array));
  });

  it('enqueueRerun throws 400 when optimistic reset loses race', async () => {
    const existing = makeRun({ status: 'failed' });
    const { svc } = setup({ existingRun: existing, resetResult: [[], 0] });
    await expect(svc.enqueueRerun(existing.orgId, new Date('2024-12-01T00:00:00.000Z'))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('listAll validates status and cursor and clamps limit', async () => {
    const { svc } = setup();
    await expect(svc.listAll({ status: 'bogus' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.listAll({ cursor: 'not-valid' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.listAll({ cursor: encodeCursor({ createdAt: 'not-a-date', id: '11111111-1111-4111-8111-111111111111' }) }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('listAll applies filters, handles non-finite limit, and returns nextCursor when more rows exist', async () => {
    const r1 = makeRun({ id: '11111111-1111-4111-8111-111111111111' });
    const r2 = makeRun({ id: '22222222-2222-4222-8222-222222222222' });
    const { svc, qb } = setup({ listRows: [r1, r2] });

    const cursor = encodeCursor({ createdAt: '2025-01-20T00:00:00.000Z', id: '33333333-3333-4333-8333-333333333333' });
    const page = await svc.listAll({ orgId: 'org-1', status: 'failed', cursor, limit: 1 });
    expect(page.items).toEqual([r1]);
    expect(page.nextCursor).toBeTruthy();
    expect(qb.andWhere).toHaveBeenCalledTimes(3);

    const fallback = await svc.listAll({ limit: Number.NaN });
    expect(qb.take).toHaveBeenLastCalledWith(101);
    expect(fallback.nextCursor).toBeNull();
  });
});
