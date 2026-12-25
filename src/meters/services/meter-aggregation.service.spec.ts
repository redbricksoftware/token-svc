import {
  ChargeCadenceENUM,
  ChargeKindENUM,
  MeterAggregationENUM,
  PricingModelENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import type { DataSource, Repository } from 'typeorm';
import type { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { Meter } from '../entities/meter.entity.js';
import type { MeterEvent } from '../entities/meter-event.entity.js';
import { MeterAggregationService } from './meter-aggregation.service.js';
import type { MetersService } from './meters.service.js';
import type { OrgFeeSchedulesService } from './org-fee-schedules.service.js';

describe('MeterAggregationService', () => {
  it('computes TIME_WEIGHTED average accurately over a period window', async () => {
    const from = new Date('2026-06-01T00:00:00.000Z');
    const mid = new Date('2026-06-16T00:00:00.000Z'); // 15 days out of 30
    const to = new Date('2026-07-01T00:00:00.000Z');
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
      getMany: jest.fn().mockResolvedValue([
        { occurredAt: from, quantityMicro: 10_000_000n },
        { occurredAt: mid, quantityMicro: 20_000_000n },
      ]),
    };
    const svc = new MeterAggregationService(
      { createQueryBuilder: () => qb } as unknown as Repository<MeterEvent>,
      {} as Repository<Organization>,
      {} as MetersService,
      {} as OrgFeeSchedulesService,
      {} as CreditPricingService,
      {} as DataSource,
    );
    const qty = await svc.aggregateMeter(
      'org-1',
      { id: 'm1', aggregation: MeterAggregationENUM.TIME_WEIGHTED } as Meter,
      from,
      to,
    );
    expect(qty).toBe(15_000_000n);
  });

  it('carries in prior TIME_WEIGHTED baseline across a mid-window change', async () => {
    const from = new Date('2026-06-01T00:00:00.000Z');
    const mid = new Date('2026-06-16T00:00:00.000Z'); // 15 days out of 30
    const to = new Date('2026-07-01T00:00:00.000Z');
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue({ occurredAt: new Date('2026-05-20T00:00:00.000Z'), quantityMicro: 10_000_000n }),
      getMany: jest.fn().mockResolvedValue([{ occurredAt: mid, quantityMicro: 20_000_000n }]),
    };
    const svc = new MeterAggregationService(
      { createQueryBuilder: () => qb } as unknown as Repository<MeterEvent>,
      {} as Repository<Organization>,
      {} as MetersService,
      {} as OrgFeeSchedulesService,
      {} as CreditPricingService,
      {} as DataSource,
    );
    const qty = await svc.aggregateMeter(
      'org-1',
      { id: 'm1', aggregation: MeterAggregationENUM.TIME_WEIGHTED } as Meter,
      from,
      to,
    );
    expect(qty).toBe(15_000_000n);
  });

  it('holds prior TIME_WEIGHTED baseline across full window when no in-window events occur', async () => {
    const from = new Date('2026-06-01T00:00:00.000Z');
    const to = new Date('2026-07-01T00:00:00.000Z');
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue({ occurredAt: new Date('2026-05-01T00:00:00.000Z'), quantityMicro: 12_500_000n }),
      getMany: jest.fn().mockResolvedValue([]),
    };
    const svc = new MeterAggregationService(
      { createQueryBuilder: () => qb } as unknown as Repository<MeterEvent>,
      {} as Repository<Organization>,
      {} as MetersService,
      {} as OrgFeeSchedulesService,
      {} as CreditPricingService,
      {} as DataSource,
    );
    const qty = await svc.aggregateMeter(
      'org-1',
      { id: 'm1', aggregation: MeterAggregationENUM.TIME_WEIGHTED } as Meter,
      from,
      to,
    );
    expect(qty).toBe(12_500_000n);
  });

  it('builds canonical period rating summary combining LLM + meters + base/flat fees', async () => {
    const from = new Date('2026-06-01T00:00:00.000Z');
    const to = new Date('2026-07-01T00:00:00.000Z');
    const qb = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ val: '10' }), // 10 unique seats
    };
    const orgRepo = {
      findOneBy: jest.fn().mockResolvedValue({ id: 'org-1', name: 'Acme', currency: 'USD' }),
    };
    const meters = {
      listMeters: jest.fn().mockResolvedValue([
        { id: 'm-seats', slug: 'seats', displayName: 'Active Seats', unit: 'seat', aggregation: MeterAggregationENUM.UNIQUE_COUNT, isActive: true },
      ]),
      resolveActiveRateCard: jest.fn().mockResolvedValue({
        id: 'rc-seats',
        pricingModel: PricingModelENUM.PER_UNIT,
        unitPriceMicroCents: 1_500_000_000n, // $15/seat
        packageSizeMicro: null,
        tiers: null,
      }),
    };
    const fees = {
      applicableFeesForPeriod: jest.fn().mockResolvedValue([
        { id: 'f1', kind: ChargeKindENUM.BASE_FEE, cadence: ChargeCadenceENUM.MONTHLY, sku: 'platform-base', name: 'Platform Fee', amountCents: 50000n },
      ]),
    };
    const ds = {
      query: jest.fn().mockResolvedValue([
        { llm: 'anthropic', model: 'claude-sonnet-4', event_count: '5', total_cost_cents: '1200', total_cost_micro_cents: '1200000000', total_credits_micro: '1200000' },
      ]),
    };
    const svc = new MeterAggregationService(
      { createQueryBuilder: () => qb } as unknown as Repository<MeterEvent>,
      orgRepo as unknown as Repository<Organization>,
      meters as unknown as MetersService,
      fees as unknown as OrgFeeSchedulesService,
      { currentOrNull: jest.fn().mockResolvedValue(1_000_000n) } as unknown as CreditPricingService,
      ds as unknown as DataSource,
    );

    const summary = await svc.buildOrgPeriodSummary('org-1', from, to);
    expect(summary.lines).toHaveLength(3);
    // $12 LLM + $150 seats + $500 base fee = $662.00 (66200 cents)
    expect(summary.totalCents).toBe('66200');
  });
});
