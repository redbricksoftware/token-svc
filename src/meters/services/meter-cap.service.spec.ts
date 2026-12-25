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

    const hard = await svc.check('org-1', 'peak-storage', { additionalQuantity: '40' });
    expect(hard.canProceed).toBe(false);
    expect(hard.hardCapExceeded).toBe(true);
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
  });
});
