import { NotFoundException } from '@nestjs/common';
import { ChargeCadenceENUM, ChargeKindENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { Repository } from 'typeorm';
import type { OrgFeeSchedule } from '../entities/org-fee-schedule.entity.js';
import { OrgFeeSchedulesService } from './org-fee-schedules.service.js';

describe('OrgFeeSchedulesService', () => {
  function setup() {
    const repo = {
      find: jest.fn().mockResolvedValue([]),
      findOneBy: jest.fn(),
      create: jest.fn((v: Partial<OrgFeeSchedule>) => ({ id: 'f1', ...v })),
      save: jest.fn(async (v: OrgFeeSchedule) => v),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    return { svc: new OrgFeeSchedulesService(repo as unknown as Repository<OrgFeeSchedule>), repo };
  }

  it('creates, updates, removes, and 404s missing fee schedules', async () => {
    const { svc, repo } = setup();
    const created = await svc.create('o1', {
      kind: ChargeKindENUM.BASE_FEE,
      cadence: ChargeCadenceENUM.MONTHLY,
      sku: 'base',
      name: 'Base fee',
      amountCents: '50000',
      effectiveFrom: '2026-06-01T00:00:00Z',
    });
    expect(created.amountCents).toBe(50000n);

    repo.findOneBy.mockResolvedValueOnce(null);
    await expect(svc.update('o1', 'missing', { name: 'X' })).rejects.toBeInstanceOf(NotFoundException);

    repo.findOneBy.mockResolvedValueOnce(created);
    const updated = await svc.update('o1', 'f1', { amountCents: '60000', isActive: false });
    expect(updated.amountCents).toBe(60000n);
    expect(updated.isActive).toBe(false);

    repo.delete.mockResolvedValueOnce({ affected: 0 });
    await expect(svc.remove('o1', 'missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('filters applicable ONE_TIME and recurring fees accurately for a billing window', async () => {
    const { svc, repo } = setup();
    repo.find.mockResolvedValueOnce([
      {
        id: 'f-base',
        cadence: ChargeCadenceENUM.MONTHLY,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
        effectiveTo: null,
        isActive: true,
      },
      {
        id: 'f-expired',
        cadence: ChargeCadenceENUM.MONTHLY,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
        effectiveTo: new Date('2026-05-01T00:00:00Z'),
        isActive: true,
      },
      {
        id: 'f-one-time-in',
        cadence: ChargeCadenceENUM.ONE_TIME,
        effectiveFrom: new Date('2026-06-15T00:00:00Z'),
        effectiveTo: null,
        isActive: true,
      },
      {
        id: 'f-one-time-out',
        cadence: ChargeCadenceENUM.ONE_TIME,
        effectiveFrom: new Date('2026-05-15T00:00:00Z'),
        effectiveTo: null,
        isActive: true,
      },
    ]);
    const out = await svc.applicableFeesForPeriod(
      'o1',
      new Date('2026-06-01T00:00:00Z'),
      new Date('2026-07-01T00:00:00Z'),
    );
    expect(out.map((f) => f.id)).toEqual(['f-base', 'f-one-time-in']);
  });
});
