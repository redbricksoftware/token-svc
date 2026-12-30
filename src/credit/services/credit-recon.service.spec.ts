import type { DataSource } from 'typeorm';
import type { CreditPricingService } from './credit-pricing.service.js';
import { CreditReconService } from './credit-recon.service.js';

describe('CreditReconService', () => {
  it('computes revenue at peg and realized margin bps', async () => {
    const ds = {
      query: jest.fn().mockResolvedValue([
        {
          key: 'anthropic/claude-sonnet-4',
          event_count: '4',
          total_credits_micro: '2000000', // 2 credits
          cost_micro_cents: '1000000', // $0.01
          unknown_cost_event_count: '1',
        },
      ]),
    };
    const creditPricing = { currentOrNull: jest.fn().mockResolvedValue(1_000_000n) }; // $0.01/credit
    const svc = new CreditReconService(ds as unknown as DataSource, creditPricing as unknown as CreditPricingService);
    const out = await svc.reconcile({
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-07-01T00:00:00.000Z',
      groupBy: 'model',
    });
    expect(out.creditValueMicroCents).toBe('1000000');
    expect(out.items).toEqual([
      {
        key: 'anthropic/claude-sonnet-4',
        eventCount: '4',
        totalCreditsMicro: '2000000',
        revenueMicroCents: '2000000',
        costMicroCents: '1000000',
        realizedMarginBps: 20000,
        unknownCostEventCount: '1',
      },
    ]);
  });
});
