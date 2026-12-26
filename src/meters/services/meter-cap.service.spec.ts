import { MeterAggregationENUM, MeterCapWindowENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { Repository } from 'typeorm';
import type { MeterEvent } from '../entities/meter-event.entity.js';
import type { OrgMeterCap } from '../entities/org-meter-cap.entity.js';
import { MeterCapService } from './meter-cap.service.js';
import type { MetersService } from './meters.service.js';

describe('MeterCapService', () => {
  it('flags soft cap warning and hard cap block accurately', async () => {
    const capsRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 'cap-1',
          orgId: 'org-1',
          meterSlug: 'seats',
          window: MeterCapWindowENUM.MONTH,
          dimensionKey: null,
          dimensionValue: null,
          softCapMicro: 8_000_000n,
          hardCapMicro: 10_000_000n,
          isActive: true,
        },
      ]),
    };
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ val: '9' }),
    };
    const meters = {
      getMeterBySlug: jest.fn().mockResolvedValue({ id: 'm1', slug: 'seats', aggregation: MeterAggregationENUM.UNIQUE_COUNT }),
    };
    const svc = new MeterCapService(
      capsRepo as unknown as Repository<OrgMeterCap>,
      { createQueryBuilder: () => qb } as unknown as Repository<MeterEvent>,
      meters as unknown as MetersService,
    );

    const warn = await svc.check('org-1', 'seats', { additionalQuantity: '0' });
    expect(warn.canProceed).toBe(true);
    expect(warn.softCapExceeded).toBe(true);
    expect(warn.hardCapExceeded).toBe(false);

    const block = await svc.check('org-1', 'seats', { additionalQuantity: '1' });
    expect(block.canProceed).toBe(false);
    expect(block.hardCapExceeded).toBe(true);
    expect(block.window).toBe(MeterCapWindowENUM.MONTH);
    expect(qb.andWhere).toHaveBeenCalledWith('e.billable = true');
  });

  it('supports MAX aggregation and ignores voided events', async () => {
    const capsRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 'cap-max',
          orgId: 'org-1',
          meterSlug: 'peak-storage',
          window: MeterCapWindowENUM.MONTH,
          dimensionKey: null,
          dimensionValue: null,
          softCapMicro: 50_000_000n,
          hardCapMicro: 100_000_000n,
          isActive: true,
        },
      ]),
    };
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ val: '60000000' }),
    };
    const meters = {
      getMeterBySlug: jest.fn().mockResolvedValue({ id: 'm-max', slug: 'peak-storage', aggregation: MeterAggregationENUM.MAX }),
    };
    const svc = new MeterCapService(
      capsRepo as unknown as Repository<OrgMeterCap>,
      { createQueryBuilder: () => qb } as unknown as Repository<MeterEvent>,
      meters as unknown as MetersService,
    );

    const res = await svc.check('org-1', 'peak-storage', { additionalQuantity: '0' });
    expect(qb.andWhere).toHaveBeenCalledWith('e.billable = true');
    expect(qb.select).toHaveBeenCalledWith('COALESCE(MAX(e.quantity_micro), 0)', 'val');
    expect(res.canProceed).toBe(true);
    expect(res.softCapExceeded).toBe(true);
    expect(res.hardCapExceeded).toBe(false);
    expect(res.usedMicro).toBe('60000000');

    const belowHard = await svc.check('org-1', 'peak-storage', { additionalQuantity: '40' });
    expect(belowHard.canProceed).toBe(true);
    expect(belowHard.hardCapExceeded).toBe(false);
    expect(belowHard.usedMicro).toBe('60000000');

    const hard = await svc.check('org-1', 'peak-storage', { additionalQuantity: '100' });
    expect(hard.canProceed).toBe(false);
    expect(hard.hardCapExceeded).toBe(true);
    expect(hard.usedMicro).toBe('100000000');
  });

  it('supports LAST aggregation ordered by occurred_at DESC, id DESC', async () => {
    const capsRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 'cap-last',
          orgId: 'org-1',
          meterSlug: 'active-users',
          window: MeterCapWindowENUM.MONTH,
          dimensionKey: null,
          dimensionValue: null,
          softCapMicro: 10_000_000n,
          hardCapMicro: 20_000_000n,
          isActive: true,
        },
      ]),
    };
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ val: '12000000' }),
    };
    const meters = {
      getMeterBySlug: jest.fn().mockResolvedValue({ id: 'm-last', slug: 'active-users', aggregation: MeterAggregationENUM.LAST }),
    };
    const svc = new MeterCapService(
      capsRepo as unknown as Repository<OrgMeterCap>,
      { createQueryBuilder: () => qb } as unknown as Repository<MeterEvent>,
      meters as unknown as MetersService,
    );

    const res = await svc.check('org-1', 'active-users');
    expect(qb.andWhere).toHaveBeenCalledWith('e.billable = true');
    expect(qb.select).toHaveBeenCalledWith('e.quantity_micro', 'val');
    expect(qb.orderBy).toHaveBeenCalledWith('e.occurred_at', 'DESC');
    expect(qb.addOrderBy).toHaveBeenCalledWith('e.id', 'DESC');
    expect(qb.limit).toHaveBeenCalledWith(1);
    expect(res.canProceed).toBe(true);
    expect(res.softCapExceeded).toBe(true);
    expect(res.usedMicro).toBe('12000000');

    const lastHard = await svc.check('org-1', 'active-users', { additionalQuantity: '20' });
    expect(lastHard.canProceed).toBe(false);
    expect(lastHard.hardCapExceeded).toBe(true);
    expect(lastHard.usedMicro).toBe('20000000');
  });

  it('projects COUNT caps by +1 event (not +quantity) and deduplicates identical window queries', async () => {
    const capsRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 'cap-cnt-1',
          orgId: 'org-1',
          meterSlug: 'api-calls',
          window: MeterCapWindowENUM.DAY,
          dimensionKey: null,
          dimensionValue: null,
          softCapMicro: 4_000_000n,
          hardCapMicro: 5_000_000n,
          isActive: true,
        },
        {
          id: 'cap-cnt-2',
          orgId: 'org-1',
          meterSlug: 'api-calls',
          window: MeterCapWindowENUM.DAY,
          dimensionKey: null,
          dimensionValue: null,
          softCapMicro: 8_000_000n,
          hardCapMicro: 10_000_000n,
          isActive: true,
        },
      ]),
    };
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getCount: jest.fn().mockResolvedValue(4),
    };
    const meters = {
      getMeterBySlug: jest.fn().mockResolvedValue({ id: 'm-cnt', slug: 'api-calls', aggregation: MeterAggregationENUM.COUNT }),
    };
    const svc = new MeterCapService(
      capsRepo as unknown as Repository<OrgMeterCap>,
      { createQueryBuilder: () => qb } as unknown as Repository<MeterEvent>,
      meters as unknown as MetersService,
    );

    const res = await svc.check('org-1', 'api-calls', { additionalQuantity: '999' });
    expect(qb.getCount).toHaveBeenCalledTimes(1);
    expect(res.usedMicro).toBe('5000000');
    expect(res.hardCapExceeded).toBe(true);
  });

  it('covers CRUD, dimension filtering, SUM aggregation, threshold percents, and empty check', async () => {
    const { BadRequestException, NotFoundException } = await import('@nestjs/common');
    const capsRepo = {
      find: jest.fn().mockResolvedValue([]),
      findOneBy: jest.fn(),
      create: jest.fn((v: unknown) => v),
      save: jest.fn(async (v: unknown) => ({ id: 'cap-new', ...(v as object) })),
      delete: jest.fn().mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 0 }),
    };
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ val: '8000000' }),
    };
    const meters = {
      getMeterBySlug: jest.fn().mockResolvedValue({ id: 'm-sum', slug: 'tokens', aggregation: MeterAggregationENUM.SUM }),
    };
    const svc = new MeterCapService(
      capsRepo as unknown as Repository<OrgMeterCap>,
      { createQueryBuilder: () => qb } as unknown as Repository<MeterEvent>,
      meters as unknown as MetersService,
    );

    expect(await svc.listForOrg('org-1')).toEqual([]);
    expect((await svc.check('org-1', 'tokens')).canProceed).toBe(true);

    await expect(
      svc.create('org-1', { meterSlug: 'tokens', window: MeterCapWindowENUM.MONTH, dimensionKey: 'team', softCap: '10' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.create('org-1', { meterSlug: 'tokens', window: MeterCapWindowENUM.MONTH }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const created = await svc.create('org-1', {
      meterSlug: 'tokens',
      window: MeterCapWindowENUM.WEEK,
      dimensionKey: 'team',
      dimensionValue: 'core',
      softCap: '10',
      hardCap: '20',
      thresholdPercents: [90, 50, 50, 0, 150],
      enforceHardCap: true,
    });
    expect(created.thresholdPercents).toEqual([50, 90]);

    capsRepo.findOneBy.mockResolvedValueOnce(null);
    await expect(svc.update('org-1', 'missing', { isActive: false })).rejects.toBeInstanceOf(NotFoundException);

    capsRepo.findOneBy.mockResolvedValueOnce({ id: 'c1', orgId: 'org-1' });
    const updated = await svc.update('org-1', 'c1', { softCap: '5', hardCap: null, thresholdPercents: [80], enforceHardCap: false, isActive: false });
    expect(updated.hardCapMicro).toBeNull();
    expect(updated.softCapMicro).toBe(5_000_000n);

    await svc.remove('org-1', 'c1');
    await expect(svc.remove('org-1', 'missing')).rejects.toBeInstanceOf(NotFoundException);

    // Dimension-filtered SUM evaluation with breached threshold percents
    capsRepo.find.mockResolvedValueOnce([
      {
        id: 'cap-dim',
        orgId: 'org-1',
        meterSlug: 'tokens',
        window: MeterCapWindowENUM.WEEK,
        dimensionKey: 'team',
        dimensionValue: 'core',
        softCapMicro: 5_000_000n,
        hardCapMicro: 10_000_000n,
        thresholdPercents: [50, 80, 95],
        isActive: true,
      },
      {
        id: 'cap-subj',
        orgId: 'org-1',
        meterSlug: 'tokens',
        window: MeterCapWindowENUM.WEEK,
        dimensionKey: 'subjectId',
        dimensionValue: 'u1',
        softCapMicro: 5_000_000n,
        hardCapMicro: null,
        thresholdPercents: [],
        isActive: true,
      },
    ]);
    const evals = await svc.evaluateCapsForEvent('org-1', 'tokens', { dimensions: { team: 'core', subjectId: 'u1' } });
    expect(evals).toHaveLength(2);
    expect(evals[0].breachedThresholds).toEqual([50, 80]);
  });
});
