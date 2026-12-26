import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import type { CreditBalanceCacheService } from '../../credit/services/credit-balance-cache.service.js';
import type { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CreditReconcilerService, parseCreditKey } from './credit-reconciler.service.js';

describe('CreditReconcilerService', () => {
  it('parseCreditKey parses valid keys with colons in ISO date and rejects invalid keys', () => {
    expect(parseCreditKey('bad')).toBeNull();
    expect(parseCreditKey('other:org:month:2026-01-01T00:00:00.000Z')).toBeNull();
    expect(parseCreditKey('crspent:org:decade:2026-01-01T00:00:00.000Z')).toBeNull();
    expect(parseCreditKey('crspent:org:month:not-a-date')).toBeNull();
    expect(parseCreditKey('crspent:org-1:month:2026-01-01T00:00:00.000Z')).toEqual({
      orgId: 'org-1',
      periodType: 'month',
      periodStart: new Date('2026-01-01T00:00:00.000Z'),
    });
  });

  it('scans keys in batches, ignores malformed keys, and corrects drifted entries using CAS', async () => {
    const keysBatch1: string[] = [];
    const valsBatch1: Array<string | null> = [];
    for (let i = 0; i < 100; i++) {
      keysBatch1.push(`crspent:org-${i}:month:2026-01-01T00:00:00.000Z`);
      valsBatch1.push(i === 0 ? '999' : '100');
    }
    const keysBatch2 = ['bad:key', 'crspent:org-raced:month:2026-01-01T00:00:00.000Z'];
    const valsBatch2 = [null, '500'];

    async function* makeStream() {
      yield [];
      yield keysBatch1;
      yield keysBatch2;
    }

    const redis = {
      set: jest.fn().mockResolvedValue('OK'),
      scanStream: jest.fn().mockReturnValue(makeStream()),
      mget: jest.fn().mockResolvedValueOnce(valsBatch1).mockResolvedValueOnce(valsBatch2),
    } as unknown as Redis;

    const qb = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest
        .fn()
        .mockResolvedValueOnce(
          Array.from({ length: 100 }, (_, i) => ({ org_id: `org-${i}`, sum: '100' })),
        )
        .mockResolvedValueOnce([{ org_id: 'org-raced', sum: '50' }]),
    };
    const usageRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) } as unknown as Repository<UsageEvent>;

    const cache = {
      setBalance: jest
        .fn()
        .mockResolvedValueOnce(true) // org-0 corrected
        .mockResolvedValueOnce(false), // org-raced CAS lost
    } as unknown as CreditBalanceCacheService;

    const svc = new CreditReconcilerService(redis, usageRepo, cache);
    const res = await svc.run();

    expect(res).toEqual({ scanned: 102, corrected: 1 });
    expect(cache.setBalance).toHaveBeenCalledWith(
      'org-0',
      'month',
      new Date('2026-01-01T00:00:00.000Z'),
      '999',
      100n,
    );
    expect(cache.setBalance).toHaveBeenCalledWith(
      'org-raced',
      'month',
      new Date('2026-01-01T00:00:00.000Z'),
      '500',
      50n,
    );
  });
});
