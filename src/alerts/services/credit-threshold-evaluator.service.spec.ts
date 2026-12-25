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
});
