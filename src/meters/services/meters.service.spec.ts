import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  MeterAggregationENUM,
  MeterRateCardStatusENUM,
  PricingModelENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import type { DataSource, Repository } from 'typeorm';
import type { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import type { Meter } from '../entities/meter.entity.js';
import type { MeterRateCard } from '../entities/meter-rate-card.entity.js';
import { MetersService } from './meters.service.js';

function makeMeter(overrides: Partial<Meter> = {}): Meter {
  return {
    id: 'm1',
    slug: 'seats',
    displayName: 'Active Seats',
    unit: 'seat',
    aggregation: MeterAggregationENUM.UNIQUE_COUNT,
    description: null,
    featureKey: null,
    isActive: true,
    createdAt: new Date('2026-06-01T00:00:00Z'),
    updatedAt: new Date('2026-06-01T00:00:00Z'),
    ...overrides,
  };
}

function makeCard(overrides: Partial<MeterRateCard> = {}): MeterRateCard {
  return {
    id: 'rc1',
    meterId: 'm1',
    orgId: null,
    version: '1.0',
    status: MeterRateCardStatusENUM.DRAFT,
    pricingModel: PricingModelENUM.PER_UNIT,
    currency: 'USD',
    unitPriceMicroCents: 1_500_000_000n,
    packageSizeMicro: null,
    includedQuantityMicro: 0n,
    minimumChargeCents: null,
    maximumChargeCents: null,
    tiers: null,
    effectiveFrom: new Date('2026-06-01T00:00:00Z'),
    publishedAt: null,
    createdAt: new Date('2026-06-01T00:00:00Z'),
    ...overrides,
  };
}

describe('MetersService', () => {
  function setup() {
    const metersRepo = {
      find: jest.fn(),
      findOneBy: jest.fn(),
      create: jest.fn((v: Partial<Meter>) => makeMeter(v)),
      save: jest.fn(async (v: Meter) => v),
    };
    const rateCardsRepo = {
      find: jest.fn(),
      findOne: jest.fn(),
      findOneBy: jest.fn(),
      create: jest.fn((v: Partial<MeterRateCard>) => makeCard(v)),
      save: jest.fn(async (v: MeterRateCard) => v),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const creditPricing = { currentOrNull: jest.fn().mockResolvedValue(1_000_000n) };
    const ds = { transaction: jest.fn(async (fn: (em: unknown) => Promise<unknown>) => fn({ getRepository: () => rateCardsRepo })) };
    const svc = new MetersService(
      metersRepo as unknown as Repository<Meter>,
      rateCardsRepo as unknown as Repository<MeterRateCard>,
      creditPricing as unknown as CreditPricingService,
      ds as unknown as DataSource,
    );
    return { svc, metersRepo, rateCardsRepo, creditPricing };
  }

  it('creates and updates meters, rejecting duplicate slugs and missing ids', async () => {
    const { svc, metersRepo } = setup();
    metersRepo.findOneBy.mockResolvedValueOnce(null);
    const created = await svc.createMeter({
      slug: 'seats',
      displayName: 'Active Seats',
      unit: 'seat',
      aggregation: MeterAggregationENUM.UNIQUE_COUNT,
    });
    expect(created.slug).toBe('seats');

    metersRepo.findOneBy.mockResolvedValueOnce(makeMeter());
    await expect(
      svc.createMeter({ slug: 'seats', displayName: 'Dup', unit: 'seat', aggregation: MeterAggregationENUM.SUM }),
    ).rejects.toBeInstanceOf(ConflictException);

    metersRepo.findOneBy.mockResolvedValueOnce(null);
    await expect(svc.getMeterById('missing')).rejects.toBeInstanceOf(NotFoundException);

    metersRepo.findOneBy.mockResolvedValueOnce(makeMeter());
    const updated = await svc.updateMeter('m1', { displayName: 'Seats Updated', isActive: false });
    expect(updated.displayName).toBe('Seats Updated');
    expect(updated.isActive).toBe(false);
  });

  it('validates GRADUATED/VOLUME tiers and manages publish/retire lifecycle', async () => {
    const { svc, metersRepo, rateCardsRepo } = setup();
    metersRepo.findOneBy.mockResolvedValue(makeMeter());

    await expect(
      svc.createRateCard('m1', { version: '1.0', pricingModel: PricingModelENUM.GRADUATED, tiers: [] }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      svc.createRateCard('m1', { version: '1.0', pricingModel: PricingModelENUM.PER_UNIT, unitPriceMicroCents: '-1' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.createRateCard('m1', { version: '1.0', pricingModel: PricingModelENUM.PER_UNIT, minimumChargeCents: '-5' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.createRateCard('m1', { version: '1.0', pricingModel: PricingModelENUM.PER_UNIT, maximumChargeCents: '-1' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.createRateCard('m1', { version: '1.0', pricingModel: PricingModelENUM.PACKAGE, packageSizeMicro: '0' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    rateCardsRepo.findOne.mockResolvedValueOnce(makeCard());
    const published = await svc.publishRateCard('rc1');
    expect(published.status).toBe(MeterRateCardStatusENUM.PUBLISHED);
    expect(rateCardsRepo.update).toHaveBeenCalledTimes(1);

    rateCardsRepo.findOne.mockResolvedValueOnce(makeCard({ status: MeterRateCardStatusENUM.PUBLISHED }));
    await expect(svc.publishRateCard('rc1')).rejects.toBeInstanceOf(ConflictException);

    rateCardsRepo.findOneBy.mockResolvedValueOnce(makeCard({ status: MeterRateCardStatusENUM.PUBLISHED }));
    const retired = await svc.retireRateCard('rc1');
    expect(retired.status).toBe(MeterRateCardStatusENUM.RETIRED);

    rateCardsRepo.findOneBy.mockResolvedValueOnce(makeCard({ status: MeterRateCardStatusENUM.DRAFT }));
    await expect(svc.retireRateCard('rc1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('prefers org-specific rate card over global default and simulates cost', async () => {
    const { svc, rateCardsRepo } = setup();
    const orgCard = makeCard({ id: 'rc-org', orgId: 'org-1' });
    rateCardsRepo.findOne.mockResolvedValueOnce(orgCard);
    await expect(svc.resolveActiveRateCard('m1', 'org-1', new Date())).resolves.toEqual(orgCard);

    const globalCard = makeCard({ id: 'rc-global', orgId: null });
    rateCardsRepo.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(globalCard);
    await expect(svc.resolveActiveRateCard('m1', 'org-1', new Date())).resolves.toEqual(globalCard);

    rateCardsRepo.findOneBy.mockResolvedValueOnce(makeCard({ unitPriceMicroCents: 2_000_000_000n }));
    const sim = await svc.simulateRateCard('rc1', '1.5');
    expect(sim.totalCents).toBe('3000');
    expect(sim.totalUsd).toBe('$30.00');
    expect(sim.creditsMicro).toBe('3000000000');
  });
});
