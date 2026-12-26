import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type { BillingExportRun } from '../entities/billing-export-run.entity.js';
import type { BillingExportService } from '../services/billing-export.service.js';
import { AdminBillingExportController, serializeRun } from './admin-billing-export.controller.js';

function makeRun(overrides: Partial<BillingExportRun> = {}): BillingExportRun {
  const ts = new Date('2025-01-15T00:00:00.000Z');
  return {
    id: 'run-1',
    orgId: 'org-1',
    periodStart: new Date('2024-12-01T00:00:00.000Z'),
    periodEnd: new Date('2025-01-01T00:00:00.000Z'),
    totalCostCents: 1000n,
    eventCount: 10n,
    breakdownJson: [
      { modelId: 'm1', modelName: 'gpt-4', inputTokens: '10', outputTokens: '5', totalCostCents: '1000', eventCount: '10', unknownCostEventCount: '2' },
    ],
    lateJson: [
      {
        periodStart: '2024-11-01T00:00:00.000Z',
        periodEnd: '2024-12-01T00:00:00.000Z',
        totalCostCents: '50',
        eventCount: '1',
        breakdownByModel: [{ modelId: 'm2', modelName: 'gpt-4o', inputTokens: '1', outputTokens: '1', totalCostCents: '50', eventCount: '1', unknownCostEventCount: '3' }],
      },
    ],
    notBilledJson: { totalCostCents: '0', eventCount: '0', breakdownByModel: [] },
    status: 'delivered',
    attempts: 1,
    lastError: null,
    deliveredAt: ts,
    payloadHash: 'abc',
    builtHash: 'abc',
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  } as unknown as BillingExportRun;
}

describe('AdminBillingExportController', () => {
  it('serializeRun converts bigints, dates, and sums unknownCostEventCount', () => {
    const out = serializeRun(makeRun());
    expect(out.totalCostCents).toBe('1000');
    expect(out.eventCount).toBe('10');
    expect(out.unknownCostEventCount).toBe('5');
    expect(out.deliveredAt).toBe('2025-01-15T00:00:00.000Z');
  });

  it('serializeRun handles old runs with null notBilledJson and deliveredAt=null', () => {
    const out = serializeRun(makeRun({ notBilledJson: null, lateJson: null, deliveredAt: null, breakdownJson: null }));
    expect(out.lateUsage).toEqual([]);
    expect(out.notBilled).toBeNull();
    expect(out.unknownCostEventCount).toBe('0');
    expect(out.deliveredAt).toBeNull();
  });

  it('run rejects implausible years before 2000', async () => {
    const svc = { currentMonthStart: jest.fn(() => new Date('2026-01-01T00:00:00.000Z')) } as unknown as BillingExportService;
    const repo = { findOne: jest.fn() } as unknown as Repository<BillingExportRun>;
    const ctrl = new AdminBillingExportController(svc, repo);

    await expect(ctrl.run('org-1', { period: '1999-12' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('run rejects incomplete current or future month', async () => {
    const svc = { currentMonthStart: jest.fn(() => new Date('2026-01-01T00:00:00.000Z')) } as unknown as BillingExportService;
    const repo = { findOne: jest.fn() } as unknown as Repository<BillingExportRun>;
    const ctrl = new AdminBillingExportController(svc, repo);

    await expect(ctrl.run('org-1', { period: '2026-01' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.run('org-1', { period: '2026-05' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('run throws 404 when run vanishes after enqueueRerun', async () => {
    const svc = {
      currentMonthStart: jest.fn(() => new Date('2026-01-01T00:00:00.000Z')),
      enqueueRerun: jest.fn().mockResolvedValue('run-404'),
    } as unknown as BillingExportService;
    const repo = { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<BillingExportRun>;
    const ctrl = new AdminBillingExportController(svc, repo);

    await expect(ctrl.run('org-1', { period: '2025-12' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('run enqueues past month and returns serialized run', async () => {
    const run = makeRun({ id: 'run-ok' });
    const svc = {
      currentMonthStart: jest.fn(() => new Date('2026-01-01T00:00:00.000Z')),
      enqueueRerun: jest.fn().mockResolvedValue('run-ok'),
    } as unknown as BillingExportService;
    const repo = { findOne: jest.fn().mockResolvedValue(run) } as unknown as Repository<BillingExportRun>;
    const ctrl = new AdminBillingExportController(svc, repo);

    const res = await ctrl.run('org-1', { period: '2025-12' });
    expect(res.id).toBe('run-ok');
    expect(svc.enqueueRerun).toHaveBeenCalledWith('org-1', new Date('2025-12-01T00:00:00.000Z'));
  });
});
