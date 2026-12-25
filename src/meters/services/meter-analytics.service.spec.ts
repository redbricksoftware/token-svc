import { jest } from '@jest/globals';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MeterAggregationENUM } from '@redbricksoftware/token-svc-sdk/types';
import { MeterAnalyticsService } from './meter-analytics.service.js';

describe('MeterAnalyticsService', () => {
  const orgRepo = {
    findOneBy: jest.fn<() => Promise<unknown>>(),
    find: jest.fn<() => Promise<unknown[]>>(),
  };
  const meters = {
    getMeterBySlug: jest.fn<() => Promise<unknown>>(),
  };
  const agg = {
    buildOrgPeriodSummary: jest.fn<() => Promise<unknown>>(),
  };
  const ds = {
    query: jest.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  };

  let svc: MeterAnalyticsService;

  beforeEach(() => {
    jest.clearAllMocks();
    svc = new MeterAnalyticsService(orgRepo as never, meters as never, agg as never, ds as never);
  });

  it('validates date range, granularity, and groupBy key', async () => {
    await expect(
      svc.getMeterBreakdown('o1', {
        meterSlug: 'api-calls',
        from: '2026-07-01T00:00:00Z',
        to: '2026-06-01T00:00:00Z',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      svc.getMeterBreakdown('o1', {
        meterSlug: 'api-calls',
        from: '2026-06-01T00:00:00Z',
        to: '2026-07-01T00:00:00Z',
        groupBy: 'bad; DROP TABLE',
      }),
    ).rejects.toThrow(BadRequestException);

    orgRepo.findOneBy.mockResolvedValueOnce(null);
    await expect(
      svc.getMeterBreakdown('missing', {
        meterSlug: 'api-calls',
        from: '2026-06-01T00:00:00Z',
        to: '2026-07-01T00:00:00Z',
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('returns UTC buckets and dimension groups with exact bigint sums', async () => {
    orgRepo.findOneBy.mockResolvedValue({ id: 'o1', name: 'Acme' });
    meters.getMeterBySlug.mockResolvedValue({
      id: 'm1',
      slug: 'api-calls',
      unit: 'call',
      aggregation: MeterAggregationENUM.SUM,
    });
    ds.query
      .mockResolvedValueOnce([
        { bucket_start: new Date('2026-06-01T00:00:00.000Z'), qty_micro: '1500000', event_count: '2' },
        { bucket_start: new Date('2026-06-02T00:00:00.000Z'), qty_micro: '2000000', event_count: '1' },
      ])
      .mockResolvedValueOnce([
        { grp_key: 'us-east', qty_micro: '2500000', event_count: '2' },
        { grp_key: 'eu-west', qty_micro: '1000000', event_count: '1' },
      ]);

    const res = await svc.getMeterBreakdown('o1', {
      meterSlug: 'api-calls',
      from: '2026-06-01T00:00:00Z',
      to: '2026-06-03T00:00:00Z',
      granularity: 'day',
      groupBy: 'region',
    });

    expect(res.totalQuantityMicro).toBe('3500000');
    expect(res.totalQuantityDecimal).toBe('3.5');
    expect(res.totalEvents).toBe(3);
    expect(res.buckets).toHaveLength(2);
    expect(res.groups).toEqual([
      { key: 'us-east', quantityMicro: '2500000', quantityDecimal: '2.5', eventCount: 2 },
      { key: 'eu-west', quantityMicro: '1000000', quantityDecimal: '1', eventCount: 1 },
    ]);
  });

  it('aggregates cross-org rating summary sorted by totalCents descending', async () => {
    orgRepo.find.mockResolvedValue([
      { id: 'o1', name: 'Alpha', currency: 'USD', isActive: true },
      { id: 'o2', name: 'Beta', currency: 'USD', isActive: true },
    ]);
    agg.buildOrgPeriodSummary
      .mockResolvedValueOnce({
        orgId: 'o1',
        orgName: 'Alpha',
        currency: 'USD',
        totalCents: '1500',
        totalCreditsMicro: '1000000',
        lines: [
          { kind: 'LLM', totalCents: '1000' },
          { kind: 'METER', totalCents: '500' },
        ],
      })
      .mockResolvedValueOnce({
        orgId: 'o2',
        orgName: 'Beta',
        currency: 'USD',
        totalCents: '5000',
        totalCreditsMicro: '2000000',
        lines: [
          { kind: 'BASE_FEE', totalCents: '4900' },
          { kind: 'METER', totalCents: '100' },
        ],
      });

    const summary = await svc.getCrossOrgRatingSummary(
      new Date('2026-06-01T00:00:00Z'),
      new Date('2026-07-01T00:00:00Z'),
    );

    expect(summary.orgCount).toBe(2);
    expect(summary.llmTotalCents).toBe('1000');
    expect(summary.meterTotalCents).toBe('600');
    expect(summary.feeTotalCents).toBe('4900');
    expect(summary.totalCents).toBe('6500');
    expect(summary.totalUsd).toBe('$65.00');
    expect(summary.totalCreditsMicro).toBe('3000000');
    expect(summary.orgs.map((o) => o.orgId)).toEqual(['o2', 'o1']);
  });
});
