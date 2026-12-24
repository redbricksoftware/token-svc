import { BillingModeENUM, CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { DataSource, Repository } from 'typeorm';
import type { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import type { CreditPolicyService } from './credit-policy.service.js';
import { CreditReservationService } from './credit-reservation.service.js';
import type { PeriodCloseService } from './period-close.service.js';

describe('CreditReservationService — partial consume & custom extend TTL', () => {
  function setup(reservation: Partial<CreditReservation>) {
    const row = {
      id: 'res-1',
      orgId: 'o1',
      amountCreditsMicro: 5_000_000n,
      status: 'held' as const,
      createdAt: new Date('2026-06-01T00:00:00Z'),
      periodEnd: new Date('2026-07-01T00:00:00Z'),
      expiresAt: new Date('2026-06-01T00:15:00Z'),
      ...reservation,
    };
    const qb = {
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(row),
    };
    const repo = {
      createQueryBuilder: jest.fn(() => qb),
      save: jest.fn(async (v: unknown) => v),
    };
    const ds = { transaction: jest.fn(async (fn: (em: unknown) => Promise<unknown>) => fn({ getRepository: () => repo })) };
    const svc = new CreditReservationService(
      ds as unknown as DataSource,
      repo as unknown as Repository<CreditReservation>,
      { getForOrg: jest.fn().mockResolvedValue({ billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY }) } as unknown as CreditPolicyService,
      {} as PeriodCloseService,
    );
    return { svc, row, repo };
  }

  it('consumes partial actualCreditsMicro and reports releasedDeltaMicro', async () => {
    const { svc, row } = setup({ amountCreditsMicro: 5_000_000n });
    const res = await svc.consume('o1', 'res-1', '3200000');
    expect(res).toEqual({ consumed: true, status: 'consumed', releasedDeltaMicro: '1800000' });
    expect(row.amountCreditsMicro).toBe(3_200_000n);
    expect(row.status).toBe('consumed');
  });

  it('clamps custom extend ttlMs and caps at periodEnd', async () => {
    const { svc } = setup({ periodEnd: new Date('2026-06-01T02:00:00Z') });
    const at = new Date('2026-06-01T00:00:00Z');
    const extended = await svc.extend('o1', 'res-1', at, 60_000);
    expect(extended.extended).toBe(true);
    expect(extended.expiresAt?.toISOString()).toBe('2026-06-01T00:01:00.000Z');

    const capped = await svc.extend('o1', 'res-1', at, 86_400_000);
    expect(capped.expiresAt?.toISOString()).toBe('2026-06-01T02:00:00.000Z');
  });
});
