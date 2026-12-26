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

  it.each(['org', 'cost_center', 'erp_entity'] as const)('supports groupBy=%s without includeDescendants', async (groupBy) => {
    const { svc, query } = build([
      { key: 'grp-1', total_cost_cents: '100', total_credits_micro: '2000', event_count: '1', unknown_cost_event_count: '0' },
    ]);
    const r = await svc.getBreakdownByDimension(orgId, from, to, 'MODEL', { groupBy });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('JOIN organizations src_org'), [orgId, from, to]);
    expect(r.items[0].key).toBe('grp-1');
  });

  it('aggregates across descendants and splits billedHere vs billedIndependently', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([
        { key: 'gpt-4o', total_cost_cents: '500', total_credits_micro: '1000', event_count: '2', unknown_cost_event_count: '0' },
      ])
      .mockResolvedValueOnce([
        {
          org_id: orgId,
          org_name: 'Parent',
          erp_entity_code: 'E1',
          cost_center_code: 'C1',
          billing_org_id: orgId,
          billing_mode: 'INDEPENDENT',
          total_cost_cents: '300',
        },
        {
          org_id: '22222222-2222-2222-2222-222222222222',
          org_name: 'Sub',
          erp_entity_code: 'E2',
          cost_center_code: 'C2',
          billing_org_id: '22222222-2222-2222-2222-222222222222',
          billing_mode: 'INDEPENDENT',
          total_cost_cents: '200',
        },
      ]);
    const svc = new UsageAggregationService({ query } as unknown as DataSource);
    const r = await svc.getBreakdownByDimension(orgId, from, to, 'MODEL', { includeDescendants: true, groupBy: 'org' });
    expect(r.billedHereCostCents).toBe('300');
    expect(r.billedIndependentlyCostCents).toBe('200');
    expect(r.bySourceOrg).toHaveLength(2);
  });
});
