import { MeterAggregationENUM, MeterRateCardStatusENUM, PricingModelENUM } from '@redbricksoftware/token-svc-sdk/types';
import { AdminMetersController } from './admin-meters.controller.js';
import type { MetersService } from '../services/meters.service.js';

describe('AdminMetersController', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const meter = {
    id: 'm1',
    slug: 'seats',
    displayName: 'Seats',
    unit: 'seat',
    aggregation: MeterAggregationENUM.UNIQUE_COUNT,
    description: null,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  const card = {
    id: 'rc1',
    meterId: 'm1',
    orgId: null,
    version: '1.0',
    status: MeterRateCardStatusENUM.DRAFT,
    pricingModel: PricingModelENUM.PER_UNIT,
    currency: 'USD',
    unitPriceMicroCents: 100n,
    packageSizeMicro: null,
    includedQuantityMicro: 0n,
    minimumChargeCents: null,
    maximumChargeCents: null,
    tiers: null,
    effectiveFrom: now,
    publishedAt: null,
    createdAt: now,
  };

  it('delegates CRUD, rate card lifecycle, and simulation', async () => {
    const svc = {
      listMeters: jest.fn().mockResolvedValue([meter]),
      createMeter: jest.fn().mockResolvedValue(meter),
      updateMeter: jest.fn().mockResolvedValue(meter),
      listRateCards: jest.fn().mockResolvedValue([card]),
      createRateCard: jest.fn().mockResolvedValue(card),
      publishRateCard: jest.fn().mockResolvedValue({ ...card, status: MeterRateCardStatusENUM.PUBLISHED }),
      retireRateCard: jest.fn().mockResolvedValue({ ...card, status: MeterRateCardStatusENUM.RETIRED }),
      simulateRateCard: jest.fn().mockResolvedValue({ totalCents: '100' }),
    };
    const ctrl = new AdminMetersController(svc as unknown as MetersService);
    expect((await ctrl.list()).items[0]?.slug).toBe('seats');
    expect((await ctrl.create({ slug: 'seats', displayName: 'Seats', unit: 'seat', aggregation: MeterAggregationENUM.UNIQUE_COUNT })).id).toBe('m1');
    expect((await ctrl.update('m1', { isActive: false })).id).toBe('m1');
    expect((await ctrl.listRateCards('m1')).items[0]?.version).toBe('1.0');
    expect((await ctrl.createRateCard('m1', { version: '1.0', pricingModel: PricingModelENUM.PER_UNIT })).id).toBe('rc1');
    expect((await ctrl.publishRateCard('rc1')).status).toBe(MeterRateCardStatusENUM.PUBLISHED);
    expect((await ctrl.retireRateCard('rc1')).status).toBe(MeterRateCardStatusENUM.RETIRED);
    expect(await ctrl.simulateRateCard('rc1', { quantity: '1' })).toEqual({ totalCents: '100' });
  });
});
