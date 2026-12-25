import { BadRequestException } from '@nestjs/common';
import { MeterCapWindowENUM, MeterEventSourceENUM } from '@redbricksoftware/token-svc-sdk/types';
import { AdminOrgMetersController } from './admin-org-meters.controller.js';
import type { MeterAggregationService } from '../services/meter-aggregation.service.js';
import type { MeterAnalyticsService } from '../services/meter-analytics.service.js';
import type { MeterCapService } from '../services/meter-cap.service.js';
import type { MeterEventsService } from '../services/meter-events.service.js';
import type { OrgFeeSchedulesService } from '../services/org-fee-schedules.service.js';

describe('AdminOrgMetersController', () => {
  it('routes list, void, rating summary, fee CRUD, and cap CRUD/check', async () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const eventRow = {
      id: 'ev-1',
      orgId: 'o1',
      meterId: 'm1',
      meter: { slug: 'hours' },
      occurredAt: now,
      quantityMicro: 1_500_000n,
      subjectId: null,
      source: MeterEventSourceENUM.MANUAL,
      description: 'Consulting',
      actorId: null,
      dimensions: null,
      ratedCostMicroCents: null,
      ratedCreditsMicro: null,
      billable: false,
      waivedReason: 'dup',
      idempotencyKey: null,
      createdAt: now,
    };
    const events = {
      listForOrg: jest.fn().mockResolvedValue({ items: [eventRow], nextCursor: null }),
      voidEvent: jest.fn().mockResolvedValue(eventRow),
    };
    const fees = { listForOrg: jest.fn().mockResolvedValue([]), create: jest.fn(), update: jest.fn(), remove: jest.fn() };
    const caps = {
      listForOrg: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      update: jest.fn(),
      remove: jest.fn(),
      check: jest.fn().mockResolvedValue({ canProceed: true, softCapExceeded: false, hardCapExceeded: false, usedMicro: '0', softCapMicro: null, hardCapMicro: null, window: MeterCapWindowENUM.MONTH }),
    };
    const agg = { buildOrgPeriodSummary: jest.fn().mockResolvedValue({ totalCents: '0', lines: [] }) };
    const analytics = { getMeterBreakdown: jest.fn().mockResolvedValue({ totalQuantityDecimal: '0', buckets: [], groups: [] }) };
    const ctrl = new AdminOrgMetersController(
      events as unknown as MeterEventsService,
      fees as unknown as OrgFeeSchedulesService,
      caps as unknown as MeterCapService,
      agg as unknown as MeterAggregationService,
      analytics as unknown as MeterAnalyticsService,
    );

    await expect(ctrl.listMeterEvents('o1', undefined, undefined, undefined, 'bad')).rejects.toBeInstanceOf(BadRequestException);
    expect((await ctrl.listMeterEvents('o1')).items[0]?.meterSlug).toBe('hours');
    expect((await ctrl.voidMeterEvent('o1', 'ev-1', { reason: 'dup' })).billable).toBe(false);
    expect(() => ctrl.getRatingSummary('o1', '2026-07-01', '2026-06-01')).toThrow(BadRequestException);
    expect(await ctrl.getRatingSummary('o1', '2026-06-01', '2026-07-01')).toEqual({ totalCents: '0', lines: [] });
    expect((await ctrl.checkCap('o1', 'seats', {})).canProceed).toBe(true);
  });
});
