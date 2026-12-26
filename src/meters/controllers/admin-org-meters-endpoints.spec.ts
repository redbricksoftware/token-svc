import { BadRequestException } from '@nestjs/common';
import { ChargeCadenceENUM, ChargeKindENUM, MeterCapWindowENUM } from '@redbricksoftware/token-svc-sdk/types';
import { AdminOrgMetersController } from './admin-org-meters.controller.js';

describe('AdminOrgMetersController (all endpoints)', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const event = {
    id: 'e1',
    orgId: 'o1',
    meterId: 'm1',
    meter: { slug: 'seats', displayName: 'Seats', unit: 'seat' },
    subjectId: null,
    quantityMicro: 1_000_000n,
    ratedCostMicroCents: 500n,
    ratedCreditsMicro: 100n,
    actorId: null,
    dimensions: null,
    idempotencyKey: null,
    occurredAt: now,
    billable: true,
    waivedReason: null,
    voidedAt: null,
    voidedBy: null,
    createdAt: now,
  };
  const fee = {
    id: 'f1',
    orgId: 'o1',
    kind: ChargeKindENUM.BASE_FEE,
    cadence: ChargeCadenceENUM.MONTHLY,
    sku: 'base',
    name: 'Base',
    amountCents: 1000n,
    currency: 'USD',
    effectiveFrom: now,
    effectiveTo: null,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  const cap = {
    id: 'c1',
    orgId: 'o1',
    meterSlug: 'seats',
    window: MeterCapWindowENUM.MONTH,
    dimensionKey: null,
    dimensionValue: null,
    softCapMicro: 5_000_000n,
    hardCapMicro: 10_000_000n,
    thresholdPercents: [80],
    enforceHardCap: true,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };

  it('covers events, voids, rating summary, breakdown, fee schedules, and meter caps', async () => {
    const events = {
      listForOrg: jest.fn().mockResolvedValue({ items: [event], nextCursor: null }),
      voidEvent: jest.fn().mockResolvedValue(event),
    };
    const fees = {
      listForOrg: jest.fn().mockResolvedValue([fee]),
      create: jest.fn().mockResolvedValue(fee),
      update: jest.fn().mockResolvedValue(fee),
      remove: jest.fn().mockResolvedValue(undefined),
    };
    const caps = {
      listForOrg: jest.fn().mockResolvedValue([cap]),
      create: jest.fn().mockResolvedValue(cap),
      update: jest.fn().mockResolvedValue(cap),
      remove: jest.fn().mockResolvedValue(undefined),
      check: jest.fn().mockResolvedValue({ canProceed: true }),
    };
    const agg = { buildOrgPeriodSummary: jest.fn().mockResolvedValue({ totalCents: '0' }) };
    const analytics = { getMeterBreakdown: jest.fn().mockResolvedValue({ buckets: [] }) };
    const ctrl = new AdminOrgMetersController(events as never, fees as never, caps as never, agg as never, analytics as never);

    await expect(ctrl.listMeterEvents('o1', undefined, undefined, undefined, '0')).rejects.toBeInstanceOf(BadRequestException);
    expect((await ctrl.listMeterEvents('o1', 'seats', undefined, undefined, '10')).items).toHaveLength(1);
    expect((await ctrl.voidMeterEvent('o1', 'e1', { reason: 'dup' }, { apiKeyId: 'ak1' } as never)).id).toBe('e1');
    expect(() => ctrl.getRatingSummary('o1', 'bad', '2026-02-01')).toThrow(BadRequestException);
    expect(await ctrl.getRatingSummary('o1', '2026-01-01', '2026-02-01')).toEqual({ totalCents: '0' });
    expect(() => ctrl.getMeterBreakdown('o1', '', '2026-01-01', '2026-02-01')).toThrow(BadRequestException);
    expect(await ctrl.getMeterBreakdown('o1', 'seats', '2026-01-01', '2026-02-01')).toEqual({ buckets: [] });

    expect((await ctrl.listFees('o1')).items).toHaveLength(1);
    expect((await ctrl.createFee('o1', {} as never)).id).toBe('f1');
    expect((await ctrl.updateFee('o1', 'f1', {})).id).toBe('f1');
    await ctrl.deleteFee('o1', 'f1');

    expect((await ctrl.listCaps('o1')).items).toHaveLength(1);
    expect((await ctrl.createCap('o1', {} as never)).id).toBe('c1');
    expect((await ctrl.updateCap('o1', 'c1', {})).id).toBe('c1');
    await ctrl.deleteCap('o1', 'c1');
    expect(await ctrl.checkCap('o1', 'seats', {})).toEqual({ canProceed: true });
  });
});
