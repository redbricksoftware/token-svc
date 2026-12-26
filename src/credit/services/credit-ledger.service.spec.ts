import type { DataSource } from 'typeorm';
import { CreditLedgerService } from './credit-ledger.service.js';

describe('CreditLedgerService', () => {
  it('delegates periodBalance to readPeriodBalance using ds.manager', async () => {
    const now = new Date('2026-01-15T00:00:00.000Z');
    const ds = {
      manager: {
        query: jest
          .fn()
          .mockResolvedValueOnce([
            {
              billing_period: 'MONTHLY',
              prior_period: null,
              prior_until: null,
              terms_set_at: now,
              settled_until: null,
              metering: 'METERED',
              changes: null,
              limit_changes: null,
              grants: null,
            },
          ])
          .mockResolvedValueOnce([{ spent: '0', held: '0' }]),
      },
    } as unknown as DataSource;

    const svc = new CreditLedgerService(ds);
    const bal = await svc.periodBalance('org-1', now);
    expect(bal.metering).toBe('METERED');
    expect(bal.spentMicro).toBe(0n);
  });
});
