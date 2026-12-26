import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import type { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';
import type { PeriodCloseService } from '../services/period-close.service.js';
import { PeriodCloseCron } from './period-close-cron.js';

describe('PeriodCloseCron', () => {
  function makeRedis(setResult: string | null) {
    return { set: jest.fn().mockResolvedValue(setResult) } as unknown as Redis;
  }

  it('skips when cron leader lease is not acquired', async () => {
    const redis = makeRedis(null);
    const policyRepo = { query: jest.fn() } as unknown as Repository<OrgCreditPolicy>;
    const periodClose = { closeThrough: jest.fn() } as unknown as PeriodCloseService;

    const cron = new PeriodCloseCron(redis, policyRepo, periodClose);
    const res = await cron.run(new Date('2026-02-01T00:45:00.000Z'));

    expect(res).toEqual({ orgsClosed: 0 });
    expect(policyRepo.query).not.toHaveBeenCalled();
    expect(periodClose.closeThrough).not.toHaveBeenCalled();
  });

  it('closes all orgs with a policy or grant and continues past per-org errors', async () => {
    const redis = makeRedis('OK');
    const policyRepo = {
      query: jest.fn().mockResolvedValue([{ org_id: 'org-1' }, { org_id: 'org-2' }, { org_id: 'org-3' }]),
    } as unknown as Repository<OrgCreditPolicy>;
    const closeThrough = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce([]);
    const periodClose = { closeThrough } as unknown as PeriodCloseService;

    const cron = new PeriodCloseCron(redis, policyRepo, periodClose);
    const now = new Date('2026-02-01T00:45:00.000Z');
    const res = await cron.run(now);

    expect(res).toEqual({ orgsClosed: 2 });
    expect(closeThrough).toHaveBeenCalledTimes(3);
    expect(closeThrough).toHaveBeenCalledWith('org-1', now);
    expect(closeThrough).toHaveBeenCalledWith('org-2', now);
    expect(closeThrough).toHaveBeenCalledWith('org-3', now);
  });

  it('uses current date when no override is supplied', async () => {
    const redis = makeRedis('OK');
    const policyRepo = {
      query: jest.fn().mockResolvedValue([{ org_id: 'org-1' }]),
    } as unknown as Repository<OrgCreditPolicy>;
    const closeThrough = jest.fn().mockResolvedValue([]);
    const periodClose = { closeThrough } as unknown as PeriodCloseService;

    const cron = new PeriodCloseCron(redis, policyRepo, periodClose);
    const res = await cron.run();

    expect(res).toEqual({ orgsClosed: 1 });
    expect(closeThrough.mock.calls[0][1]).toBeInstanceOf(Date);
  });
});
