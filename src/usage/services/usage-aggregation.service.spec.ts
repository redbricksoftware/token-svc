import type { DataSource } from 'typeorm';
import { UsageAggregationService } from './usage-aggregation.service.js';

describe('UsageAggregationService', () => {
  function build(rows: unknown[]): { svc: UsageAggregationService; query: jest.Mock } {
    const query = jest.fn().mockResolvedValue(rows);
    const ds = { query } as unknown as DataSource;
    return { svc: new UsageAggregationService(ds), query };
  }

  const orgId = '11111111-1111-1111-1111-111111111111';
  const from = '2026-05-01T00:00:00Z';
  const to = '2026-06-01T00:00:00Z';

  it('aggregates daily rollups from usage_events in UTC', async () => {
    const { svc, query } = build([
      { day: '2026-05-20', total_cost_cents: '300', total_credits_micro: '6000000', event_count: '3', unknown_cost_event_count: '1' },
    ]);
    const r = await svc.getDailyRollups(orgId, from, to);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM usage_events e'), [orgId, from, to]);
    expect(r).toEqual({
      items: [{ day: '2026-05-20', totalCostCents: '300', totalCreditsMicro: '6000000', eventCount: '3', unknownCostEventCount: '1' }],
      from,
      to,
      granularity: 'day',
    });
  });

  it.each(['VENDOR', 'MODEL'] as const)('computes breakdown by %s', async (by) => {
    const { svc, query } = build([
      { key: by === 'VENDOR' ? 'anthropic' : 'claude-sonnet-4', total_cost_cents: '300', total_credits_micro: '5000000', event_count: '2', unknown_cost_event_count: '0' },
    ]);
    const r = await svc.getBreakdownByDimension(orgId, from, to, by);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM usage_events e'), [orgId, from, to]);
    expect(r.by).toBe(by);
    expect(r.items[0].totalCreditsMicro).toBe('5000000');
  });
});
