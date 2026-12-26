import type { Redis } from 'ioredis';
import type { DataSource, Repository } from 'typeorm';
import type { MailService } from '../../notifications/mail.service.js';
import type { UsageRollup } from '../../usage/entities/usage-rollup.entity.js';
import { IntegrityCheckService } from './integrity-check.service.js';

describe('IntegrityCheckService', () => {
  const origEnv = process.env;

  beforeEach(() => {
    process.env = { ...origEnv };
  });

  afterAll(() => {
    process.env = origEnv;
  });

  function setup(opts: {
    leaseOk?: boolean;
    topOrgs?: Array<{ org_id: string }>;
    rollups?: Array<Partial<UsageRollup>>;
    costRows?: Array<{ period_type: string; period_start: Date; event_sum: string | null }>;
    mailSend?: jest.Mock;
  }) {
    const redis = { set: jest.fn().mockResolvedValue(opts.leaseOk === false ? null : 'OK') } as unknown as Redis;
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue(opts.rollups ?? []),
    };
    const rollupRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) } as unknown as Repository<UsageRollup>;
    const ds = {
      query: jest
        .fn()
        .mockResolvedValueOnce(opts.topOrgs ?? [])
        .mockResolvedValueOnce(opts.costRows ?? []),
    } as unknown as DataSource;
    const mail = { send: opts.mailSend ?? jest.fn().mockResolvedValue(undefined) } as unknown as MailService;
    return { svc: new IntegrityCheckService(redis, rollupRepo, ds, mail), mail, ds };
  }

  it('skips when cron leader lease is not acquired', async () => {
    const { svc, ds } = setup({ leaseOk: false });
    expect(await svc.run()).toEqual({ sampled: 0, drifts: 0 });
    expect(ds.query).not.toHaveBeenCalled();
  });

  it('returns zeroes when no active orgs exist in the last 24h', async () => {
    const { svc } = setup({ topOrgs: [] });
    expect(await svc.run()).toEqual({ sampled: 0, drifts: 0 });
  });

  it('continues when an org has no rollups', async () => {
    const { svc } = setup({ topOrgs: [{ org_id: 'org-1' }], rollups: [] });
    expect(await svc.run()).toEqual({ sampled: 1, drifts: 0 });
  });

  it('detects drift, falls back to 0 when period missing from grouped query, and alerts ops recipients', async () => {
    process.env.OPS_INTEGRITY_RECIPIENTS = 'ops1@example.com, ops2@example.com';
    const d1 = new Date('2026-01-01T00:00:00.000Z');
    const d2 = new Date('2026-01-02T00:00:00.000Z');
    const mailSend = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('ses down'));
    const { svc } = setup({
      topOrgs: [{ org_id: 'org-1' }],
      rollups: [
        { periodType: 'month', periodStart: d1, totalCostCents: 100n },
        { periodType: 'day', periodStart: d2, totalCostCents: 50n },
      ],
      costRows: [{ period_type: 'month', period_start: d1, event_sum: '80' }],
      mailSend,
    });

    const res = await svc.run();
    expect(res).toEqual({ sampled: 1, drifts: 2 });
    expect(mailSend).toHaveBeenCalledTimes(2);
    expect(mailSend).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'ops1@example.com', subject: expect.stringContaining('2 mismatch(es)') }),
    );
  });

  it('reports zero drifts when rollups match events and skips mail when recipients unset', async () => {
    delete process.env.OPS_INTEGRITY_RECIPIENTS;
    const d1 = new Date('2026-01-01T00:00:00.000Z');
    const { svc, mail } = setup({
      topOrgs: [{ org_id: 'org-1' }],
      rollups: [{ periodType: 'month', periodStart: d1, totalCostCents: 80n }],
      costRows: [{ period_type: 'month', period_start: d1, event_sum: '80' }],
    });

    expect(await svc.run()).toEqual({ sampled: 1, drifts: 0 });
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('skips alertOps when OPS_INTEGRITY_RECIPIENTS is blank or whitespace', async () => {
    process.env.OPS_INTEGRITY_RECIPIENTS = ' , ';
    const d1 = new Date('2026-01-01T00:00:00.000Z');
    const { svc, mail } = setup({
      topOrgs: [{ org_id: 'org-1' }],
      rollups: [{ periodType: 'month', periodStart: d1, totalCostCents: 100n }],
      costRows: [{ period_type: 'month', period_start: d1, event_sum: null }],
    });

    expect(await svc.run()).toEqual({ sampled: 1, drifts: 1 });
    expect(mail.send).not.toHaveBeenCalled();
  });
});
