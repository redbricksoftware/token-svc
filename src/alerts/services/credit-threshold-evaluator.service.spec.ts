import { BillingModeENUM, CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { DataSource, Repository } from 'typeorm';
import type { CreditGrant } from '../../credit/entities/credit-grant.entity.js';
import type { CreditGateService } from '../../credit-policy/services/credit-gate.service.js';
import type { CreditPolicyService } from '../../credit-policy/services/credit-policy.service.js';
import { CreditThresholdEvaluatorService } from './credit-threshold-evaluator.service.js';

describe('CreditThresholdEvaluatorService', () => {
  function setup() {
    const redis = { set: jest.fn().mockResolvedValue('OK') };
    const policy = {
      getForOrg: jest.fn().mockResolvedValue({
        orgId: 'o1',
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.MONTHLY,
        allotmentCredits: 1000n,
        overageCapCredits: null,
        rolloverPercent: 0,
        thresholdPercents: [80, 95],
        negotiatedOverageRateMicroCents: null,
        dailyCutoffCredits: null,
        weeklyCutoffCredits: null,
        dailyWarningCredits: null,
        weeklyWarningCredits: null,
      }),
    };
    const gate = {
      creditVerdict: jest.fn().mockResolvedValue({
        configured: true,
        canProceed: true,
        blockedBy: null,
        boundWindow: null,
        softCapExceeded: false,
        warnings: [],
        billingMode: BillingModeENUM.PREPAID,
        allotmentCredits: 1000n,
        grantedCredits: 1000n,
        spentCredits: 850n,
        remainingCredits: 150n,
        overageCapCredits: null,
        effectiveLimitCredits: 1000n,
        periodLimitReached: false,
      }),
    };
    const grants = {
      createQueryBuilder: jest.fn(() => ({
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({ sum: '0' }),
      })),
    };
    const jobs = { add: jest.fn().mockResolvedValue(undefined) };
    const ds = { query: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };

    const svc = new CreditThresholdEvaluatorService(
      redis as unknown as Redis,
      policy as unknown as CreditPolicyService,
      gate as unknown as CreditGateService,
      grants as unknown as Repository<CreditGrant>,
      jobs as unknown as Queue,
      ds as unknown as DataSource,
    );
    return { svc, policy, gate, jobs, ds };
  }

  it('fires PCT_80 alert when spend crosses 80% threshold and dedups when INSERT returns empty', async () => {
    const { svc, jobs, ds } = setup();
    await svc.evaluate({ orgId: 'o1' });
    expect(jobs.add).toHaveBeenCalledTimes(1);
    expect(jobs.add.mock.calls[0]?.[1]).toMatchObject({ thresholdKind: 'PCT_80', type: 'CREDIT_THRESHOLD', percent: 80 });

    jobs.add.mockClear();
    ds.query.mockResolvedValueOnce([]);
    await svc.evaluate({ orgId: 'o1' });
    expect(jobs.add).not.toHaveBeenCalled();
  });

  it('fires DAILY_WARN and WEEKLY_WARN velocity alerts even when allotment is 0', async () => {
    const { svc, policy, gate, jobs } = setup();
    policy.getForOrg.mockResolvedValueOnce({
      orgId: 'o1',
      billingMode: BillingModeENUM.POSTPAID,
      billingPeriod: CreditBillingPeriodENUM.MONTHLY,
      allotmentCredits: 0n,
      overageCapCredits: null,
      rolloverPercent: 0,
      thresholdPercents: [],
      negotiatedOverageRateMicroCents: null,
      dailyCutoffCredits: null,
      weeklyCutoffCredits: null,
      dailyWarningCredits: 100n,
      weeklyWarningCredits: 500n,
    });
    gate.creditVerdict.mockResolvedValueOnce({
      configured: true,
      canProceed: true,
      blockedBy: null,
      boundWindow: null,
      softCapExceeded: true,
      warnings: [
        { kind: 'DAILY_WARNING', window: 'DAY', used: '120', limit: '100' },
        { kind: 'WEEKLY_WARNING', window: 'WEEK', used: '520', limit: '500' },
      ],
      billingMode: BillingModeENUM.POSTPAID,
      allotmentCredits: 0n,
      grantedCredits: 0n,
      spentCredits: 520n,
      remainingCredits: -520n,
      overageCapCredits: null,
      effectiveLimitCredits: 0n,
      periodLimitReached: false,
    });

    await svc.evaluate({ orgId: 'o1' });
    expect(jobs.add).toHaveBeenCalledTimes(2);
    expect(jobs.add.mock.calls[0]?.[1]).toMatchObject({ type: 'CREDIT_VELOCITY_WARNING' });
    expect((jobs.add.mock.calls[0]?.[1] as { thresholdKind: string }).thresholdKind).toMatch(/^DAILY_WARN_\d{4}-\d{2}-\d{2}$/);
    expect(jobs.add.mock.calls[1]?.[1]).toMatchObject({ type: 'CREDIT_VELOCITY_WARNING' });
    expect((jobs.add.mock.calls[1]?.[1] as { thresholdKind: string }).thresholdKind).toMatch(/^WEEKLY_WARN_\d{4}-W\d{2}$/);
  });

  it('fires DAILY_CUTOFF and WEEKLY_CUTOFF alerts even when allotment is 0', async () => {
    const { svc, policy, gate, jobs } = setup();
    policy.getForOrg.mockResolvedValueOnce({
      orgId: 'o1',
      billingMode: BillingModeENUM.POSTPAID,
      billingPeriod: CreditBillingPeriodENUM.MONTHLY,
      allotmentCredits: 0n,
      overageCapCredits: null,
      rolloverPercent: 0,
      thresholdPercents: [],
      negotiatedOverageRateMicroCents: null,
      dailyCutoffCredits: 200n,
      weeklyCutoffCredits: null,
      dailyWarningCredits: null,
      weeklyWarningCredits: null,
    });
    gate.creditVerdict.mockResolvedValueOnce({
      configured: true,
      canProceed: false,
      blockedBy: 'CREDITS',
      boundWindow: 'DAY',
      softCapExceeded: false,
      warnings: [],
      billingMode: BillingModeENUM.POSTPAID,
      allotmentCredits: 0n,
      grantedCredits: 0n,
      spentCredits: 250n,
      remainingCredits: -250n,
      overageCapCredits: null,
      effectiveLimitCredits: 0n,
      periodLimitReached: false,
    });

    await svc.evaluate({ orgId: 'o1' });
    expect(jobs.add).toHaveBeenCalledTimes(1);
    expect(jobs.add.mock.calls[0]?.[1]).toMatchObject({ type: 'CREDIT_VELOCITY_CUTOFF' });
  });

  it('fires CUTOFF, OVERAGE_STARTED, OVERAGE_CAP, and WEEKLY_CUTOFF alerts', async () => {
    const { svc, policy, gate, jobs } = setup();
    policy.getForOrg.mockResolvedValueOnce({
      orgId: 'o1',
      billingMode: BillingModeENUM.POSTPAID,
      billingPeriod: CreditBillingPeriodENUM.MONTHLY,
      allotmentCredits: 1000n,
      overageCapCredits: 200n,
      rolloverPercent: 0,
      thresholdPercents: [],
      negotiatedOverageRateMicroCents: null,
      dailyCutoffCredits: null,
      weeklyCutoffCredits: 500n,
      dailyWarningCredits: null,
      weeklyWarningCredits: null,
    });
    gate.creditVerdict.mockResolvedValueOnce({
      configured: true,
      canProceed: false,
      blockedBy: 'CREDITS',
      boundWindow: 'WEEK',
      softCapExceeded: false,
      warnings: [],
      billingMode: BillingModeENUM.POSTPAID,
      allotmentCredits: 1000n,
      grantedCredits: 1000n,
      spentCredits: 1200n,
      remainingCredits: -200n,
      overageCapCredits: 200n,
      effectiveLimitCredits: 1200n,
      periodLimitReached: true,
    });

    await svc.evaluate({ orgId: 'o1' });
    const kinds = jobs.add.mock.calls.map((c) => (c[1] as { thresholdKind: string }).thresholdKind);
    expect(kinds).toContain('CUTOFF');
    expect(kinds).toContain('OVERAGE_CAP');
    expect(kinds.some((k) => k.startsWith('WEEKLY_CUTOFF_'))).toBe(true);

    jobs.add.mockClear();
    gate.creditVerdict.mockResolvedValueOnce({
      configured: true,
      canProceed: true,
      blockedBy: null,
      boundWindow: null,
      softCapExceeded: false,
      warnings: [],
      billingMode: BillingModeENUM.POSTPAID,
      allotmentCredits: 1000n,
      grantedCredits: 1000n,
      spentCredits: 1050n,
      remainingCredits: -50n,
      overageCapCredits: null,
      effectiveLimitCredits: 1000n,
      periodLimitReached: false,
    });
    await svc.evaluate({ orgId: 'o1' });
    const kinds2 = jobs.add.mock.calls.map((c) => (c[1] as { thresholdKind: string }).thresholdKind);
    expect(kinds2).toContain('OVERAGE_STARTED');
  });

  it('reconcileUndelivered replays snapshot rows, legacy rows, and skips poison rows', async () => {
    const { svc, jobs, ds, gate } = setup();
    (jobs as unknown as { getJob: jest.Mock }).getJob = jest.fn().mockResolvedValue(null);
    ds.query.mockResolvedValueOnce([
      { org_id: 'o1', period_key: '2026-01', threshold_kind: 'PCT_80', spent_credits: '800', allotment_credits: '1000' },
      { org_id: 'o1', period_key: '2026-01', threshold_kind: 'CUTOFF', spent_credits: '1000', allotment_credits: '1000' },
      { org_id: 'o1', period_key: '2026-01', threshold_kind: 'OVERAGE_STARTED', spent_credits: '1100', allotment_credits: '1000' },
      { org_id: 'o1', period_key: '2026-01', threshold_kind: 'OVERAGE_CAP', spent_credits: '1200', allotment_credits: '1000' },
      { org_id: 'o1', period_key: '2026-01', threshold_kind: 'OVERAGE_CLOSED', spent_credits: '200', allotment_credits: '1000' },
      { org_id: 'o1', period_key: '2026-01', threshold_kind: 'DAILY_WARN_2026-01-10', spent_credits: '50', allotment_credits: '1000' },
      { org_id: 'o1', period_key: '2026-01', threshold_kind: 'WEEKLY_CUTOFF_2026-W02', spent_credits: '500', allotment_credits: '1000' },
      // Legacy row with null snapshot -> re-queries gate
      { org_id: 'o1', period_key: '2026-01', threshold_kind: 'PCT_95', spent_credits: null, allotment_credits: null },
      // Poison row -> skipped without aborting
      { org_id: 'o1', period_key: '2026-01', threshold_kind: 'UNKNOWN_KIND', spent_credits: '1', allotment_credits: '1' },
      // Legacy row with invalid period_key -> skipped
      { org_id: 'o1', period_key: 'bad-key', threshold_kind: 'PCT_50', spent_credits: null, allotment_credits: null },
    ]);

    await svc.reconcileUndelivered();
    expect(jobs.add).toHaveBeenCalledTimes(8);
    expect(gate.creditVerdict).toHaveBeenCalled();

    // Empty sweep is a no-op
    jobs.add.mockClear();
    ds.query.mockResolvedValueOnce([]);
    await svc.reconcileUndelivered();
    expect(jobs.add).not.toHaveBeenCalled();
  });

  it('reconcileUndeliveredCron acquires leader lease and swallows errors', async () => {
    const { svc, ds } = setup();
    const redis = (svc as unknown as { redis: { set: jest.Mock } }).redis;
    redis.set.mockResolvedValueOnce(null);
    await svc.reconcileUndeliveredCron();
    expect(ds.query).not.toHaveBeenCalled();

    redis.set.mockResolvedValueOnce('OK');
    ds.query.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.reconcileUndeliveredCron()).resolves.toBeUndefined();
  });

  it('returns early when allotment is 0 and no velocity caps configured', async () => {
    const { svc, policy, gate, jobs } = setup();
    policy.getForOrg.mockResolvedValueOnce({
      orgId: 'o1',
      billingMode: BillingModeENUM.PREPAID,
      billingPeriod: CreditBillingPeriodENUM.MONTHLY,
      allotmentCredits: 0n,
      overageCapCredits: null,
      rolloverPercent: 0,
      thresholdPercents: [80],
      negotiatedOverageRateMicroCents: null,
      dailyCutoffCredits: null,
      weeklyCutoffCredits: null,
      dailyWarningCredits: null,
      weeklyWarningCredits: null,
    });
    gate.creditVerdict.mockResolvedValueOnce({
      configured: false,
      canProceed: true,
      blockedBy: null,
      boundWindow: null,
      softCapExceeded: false,
      warnings: [],
      billingMode: BillingModeENUM.PREPAID,
      allotmentCredits: 0n,
      grantedCredits: 0n,
      spentCredits: 0n,
      remainingCredits: 0n,
      overageCapCredits: null,
      effectiveLimitCredits: 0n,
      periodLimitReached: false,
    });
    await svc.evaluate({ orgId: 'o1' });
    expect(jobs.add).not.toHaveBeenCalled();
  });
});
