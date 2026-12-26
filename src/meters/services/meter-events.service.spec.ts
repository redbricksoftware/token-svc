import { BadRequestException, ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import {
  MeterAggregationENUM,
  MeterCapWindowENUM,
  MeterEventSourceENUM,
  PricingModelENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import type { Queue } from 'bullmq';
import type { Repository } from 'typeorm';
import type { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { MeterEvent } from '../entities/meter-event.entity.js';
import type { MeterCapService } from './meter-cap.service.js';
import { MeterEventsService } from './meter-events.service.js';
import type { MetersService } from './meters.service.js';

describe('MeterEventsService', () => {
  function setup() {
    const qb = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
    };
    const eventsRepo = {
      findOneBy: jest.fn().mockResolvedValue(null),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v: Partial<MeterEvent>) => ({ id: 'ev-1', createdAt: new Date('2026-06-01T00:00:00Z'), ...v })),
      save: jest.fn(async (v: MeterEvent) => v),
      createQueryBuilder: jest.fn(() => qb),
    };
    const orgRepo = { findOneBy: jest.fn().mockResolvedValue({ id: 'o1', isActive: true }) };
    const meters = {
      getMeterBySlug: jest.fn().mockResolvedValue({ id: 'm1', slug: 'hours', isActive: true, aggregation: MeterAggregationENUM.SUM }),
      resolveActiveRateCard: jest.fn().mockResolvedValue(null),
    };
    const creditPricing = { resolveAtOrNull: jest.fn().mockResolvedValue(1_000_000n) };
    const svc = new MeterEventsService(
      eventsRepo as unknown as Repository<MeterEvent>,
      orgRepo as unknown as Repository<Organization>,
      meters as unknown as MetersService,
      creditPricing as unknown as CreditPricingService,
    );
    return { svc, eventsRepo, orgRepo, meters, qb };
  }

  it('records fractional usage with real-time PER_UNIT rating', async () => {
    const { svc, meters } = setup();
    meters.resolveActiveRateCard.mockResolvedValueOnce({
      pricingModel: PricingModelENUM.PER_UNIT,
      unitPriceMicroCents: 15_000_000_000n, // $150/hr
      packageSizeMicro: null,
      tiers: null,
    });
    const out = await svc.record('o1', {
      meterSlug: 'hours',
      occurredAt: new Date().toISOString(),
      quantity: '1.5',
      description: 'Consulting',
    });
    expect(out).toMatchObject({
      replayed: false,
      quantityMicro: '1500000',
      quantityDecimal: '1.5',
      ratedCostMicroCents: '22500000000',
    });
  });

  it('handles inactive org, inactive meter, invalid date, replay, and 23505 race', async () => {
    const { svc, orgRepo, meters, eventsRepo } = setup();
    orgRepo.findOneBy.mockResolvedValueOnce({ id: 'o1', isActive: false });
    await expect(
      svc.record('o1', { meterSlug: 'hours', occurredAt: new Date().toISOString(), quantity: '1' }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    meters.getMeterBySlug.mockResolvedValueOnce({ id: 'm1', slug: 'hours', isActive: false });
    await expect(
      svc.record('o1', { meterSlug: 'hours', occurredAt: new Date().toISOString(), quantity: '1' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      svc.record('o1', { meterSlug: 'hours', occurredAt: 'bad-date', quantity: '1' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const existing = { id: 'ev-existing', quantityMicro: 100_000n, ratedCostMicroCents: null, ratedCreditsMicro: null };
    eventsRepo.findOneBy.mockResolvedValueOnce(existing);
    const replay = await svc.record('o1', {
      meterSlug: 'hours',
      occurredAt: new Date().toISOString(),
      quantity: '0.1',
      idempotencyKey: 'k1',
    });
    expect(replay.replayed).toBe(true);
    expect(replay.quantityDecimal).toBe('0.1');

    // Concurrent 23505 recovery
    eventsRepo.findOneBy.mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
    eventsRepo.save.mockRejectedValueOnce({ code: '23505', constraint: 'meter_events_idem_idx' });
    const race = await svc.record('o1', {
      meterSlug: 'hours',
      occurredAt: new Date().toISOString(),
      quantity: '0.1',
      idempotencyKey: 'k1',
    });
    expect(race.replayed).toBe(true);
    expect(race.id).toBe('ev-existing');
  });

  it('voids an existing event and rejects missing events', async () => {
    const { svc, eventsRepo } = setup();
    eventsRepo.findOne.mockResolvedValueOnce(null);
    await expect(svc.voidEvent('o1', 'missing', 'duplicate')).rejects.toBeInstanceOf(NotFoundException);

    eventsRepo.findOne.mockResolvedValueOnce({
      id: 'ev-1',
      orgId: 'o1',
      billable: true,
      waivedReason: null,
      source: MeterEventSourceENUM.MANUAL,
    });
    const voided = await svc.voidEvent('o1', 'ev-1', 'Entered in error');
    expect(voided.billable).toBe(false);
    expect(voided.waivedReason).toBe('Entered in error');
  });

  it('validates listForOrg cursor and builds nextCursor', async () => {
    const { svc, qb } = setup();
    await expect(svc.listForOrg('o1', { cursor: 'bad-cursor' })).rejects.toBeInstanceOf(BadRequestException);

    qb.getMany.mockResolvedValueOnce([
      { id: 'e1', occurredAt: new Date('2026-06-02T00:00:00.000Z') },
      { id: 'e2', occurredAt: new Date('2026-06-01T00:00:00.000Z') },
    ]);
    const page = await svc.listForOrg('o1', { limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe('2026-06-02T00:00:00.000Z|e1');
  });

  it('returns inline capWarnings, enqueues EVALUATE_METER_THRESHOLDS, and rejects enforced hard caps with 429', async () => {
    const { eventsRepo, orgRepo, meters } = setup();
    const capService = {
      evaluateCapsForEvent: jest.fn().mockResolvedValueOnce([
        {
          cap: {
            id: 'cap-1',
            window: MeterCapWindowENUM.MONTH,
            softCapMicro: 8_000_000n,
            hardCapMicro: 10_000_000n,
            enforceHardCap: false,
            thresholdPercents: [75],
          },
          windowKey: '2026-06',
          currentUsed: 7_500_000n,
          projected: 8_500_000n,
          breachedThresholds: [75],
          thresholdLimitMicro: 10_000_000n,
          softCapExceeded: true,
          hardCapExceeded: false,
        },
      ]),
    };
    const jobs = { add: jest.fn().mockResolvedValue(undefined) };
    const svc = new MeterEventsService(
      eventsRepo as unknown as Repository<MeterEvent>,
      orgRepo as unknown as Repository<Organization>,
      meters as unknown as MetersService,
      { resolveAtOrNull: jest.fn().mockResolvedValue(null) } as unknown as CreditPricingService,
      capService as unknown as MeterCapService,
      jobs as unknown as Queue,
    );

    const res = await svc.record('o1', {
      meterSlug: 'hours',
      occurredAt: new Date().toISOString(),
      quantity: '1',
    });
    expect(res.capWarnings).toHaveLength(2);
    expect(res.hardCapExceeded).toBeUndefined();
    expect(jobs.add).toHaveBeenCalledWith('evaluate-meter-thresholds', expect.objectContaining({ orgId: 'o1', meterSlug: 'hours' }), expect.any(Object));

    capService.evaluateCapsForEvent.mockResolvedValueOnce([
      {
        cap: {
          id: 'cap-1',
          window: MeterCapWindowENUM.MONTH,
          softCapMicro: 8_000_000n,
          hardCapMicro: 10_000_000n,
          enforceHardCap: true,
          thresholdPercents: [75],
        },
        windowKey: '2026-06',
        currentUsed: 9_000_000n,
        projected: 11_000_000n,
        breachedThresholds: [75],
        thresholdLimitMicro: 10_000_000n,
        softCapExceeded: true,
        hardCapExceeded: true,
      },
    ]);
    const caught = await svc
      .record('o1', { meterSlug: 'hours', occurredAt: new Date().toISOString(), quantity: '2' })
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(429);
  });

  it('rejects out-of-skew occurredAt unless allowPastSkew is true, merges subjectId, and uses advisory-lock transaction', async () => {
    const { eventsRepo, orgRepo, meters } = setup();
    const txQuery = jest.fn().mockResolvedValue([]);
    const txRepo = { save: jest.fn(async (v: MeterEvent) => v) };
    const transaction = jest.fn(async (fn: (tx: { query: typeof txQuery; getRepository: () => typeof txRepo }) => Promise<unknown>) =>
      fn({ query: txQuery, getRepository: () => txRepo }),
    );
    (eventsRepo as unknown as { manager: { transaction: typeof transaction } }).manager = { transaction };

    const capService = {
      evaluateCapsForEvent: jest.fn().mockResolvedValue([]),
    };
    const svc = new MeterEventsService(
      eventsRepo as unknown as Repository<MeterEvent>,
      orgRepo as unknown as Repository<Organization>,
      meters as unknown as MetersService,
      { resolveAtOrNull: jest.fn().mockResolvedValue(null) } as unknown as CreditPricingService,
      capService as unknown as MeterCapService,
    );

    const futureIso = new Date(Date.now() + 60 * 60_000).toISOString();
    await expect(svc.record('o1', { meterSlug: 'hours', occurredAt: futureIso, quantity: '1' })).rejects.toBeInstanceOf(
      BadRequestException,
    );

    const oldIso = new Date(Date.now() - 48 * 60 * 60_000).toISOString();
    await expect(svc.record('o1', { meterSlug: 'hours', occurredAt: oldIso, quantity: '1' })).rejects.toBeInstanceOf(
      BadRequestException,
    );

    await svc.record(
      'o1',
      { meterSlug: 'hours', occurredAt: oldIso, quantity: '1', subjectId: 'user-42', dimensions: { region: 'us' } },
      { allowPastSkew: true },
    );
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(txQuery).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
      ['meter-cap', 'o1:m1'],
    );
    expect(capService.evaluateCapsForEvent).toHaveBeenCalledWith(
      'o1',
      'hours',
      { additionalQuantity: '1', dimensions: { region: 'us', subjectId: 'user-42', subject_id: 'user-42' } },
      new Date(oldIso),
      txRepo,
    );
    expect(txRepo.save).toHaveBeenCalledTimes(1);
  });

  it('voidEvent records voidedBy actor attribution and voidedAt timestamp', async () => {
    const { eventsRepo, orgRepo, meters } = setup();
    const row = {
      id: 'ev-1',
      orgId: 'o1',
      billable: true,
      waivedReason: null,
      voidedBy: null,
      voidedAt: null,
    } as MeterEvent;
    eventsRepo.findOne.mockResolvedValueOnce(row);
    const svc = new MeterEventsService(
      eventsRepo as unknown as Repository<MeterEvent>,
      orgRepo as unknown as Repository<Organization>,
      meters as unknown as MetersService,
      { resolveAtOrNull: jest.fn().mockResolvedValue(null) } as unknown as CreditPricingService,
    );

    const before = Date.now();
    const voided = await svc.voidEvent('o1', 'ev-1', 'duplicate charge', 'actor:billing-1');
    expect(voided.billable).toBe(false);
    expect(voided.waivedReason).toBe('duplicate charge');
    expect(voided.voidedBy).toBe('actor:billing-1');
    expect(voided.voidedAt).toBeInstanceOf(Date);
    expect(voided.voidedAt!.getTime()).toBeGreaterThanOrEqual(before);
  });
});
