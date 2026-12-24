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
  });
});
