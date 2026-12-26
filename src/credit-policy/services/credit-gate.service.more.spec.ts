import { BillingModeENUM, CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditMeteringENUM } from '../../credit/shared/credit-metering.enum.js';
import { CreditGateService } from './credit-gate.service.js';

describe('CreditGateService (velocity warnings & pool org resolution)', () => {
  const now = new Date('2026-01-15T12:00:00.000Z');

  function makeQb(sum: string) {
    return {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ sum }),
    };
  }

  it('evaluateVelocityWarnings emits DAILY_WARNING and WEEKLY_WARNING when thresholds breached', async () => {
    const usage = { createQueryBuilder: jest.fn(() => makeQb(String(60_000_000n))) };
    const reservations = { createQueryBuilder: jest.fn(() => makeQb(String(10_000_000n))) };
    const svc = new CreditGateService({} as never, {} as never, usage as never, reservations as never, {} as never);

    const warnings = await svc.evaluateVelocityWarnings('org-1', { dailyWarningCredits: 50n, weeklyWarningCredits: 60n }, now);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatchObject({ kind: 'DAILY_WARNING', window: 'DAY', used: '70', limit: '50' });
    expect(warnings[1]).toMatchObject({ kind: 'WEEKLY_WARNING', window: 'WEEK', used: '70', limit: '60' });
  });

  it('creditVerdict resolves shared credit_pool_org_id, triggers ensureAllotment if missing, and flags period threshold warnings', async () => {
    const policy = {
      getForOrg: jest.fn().mockResolvedValue({
        orgId: 'pool-org',
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.MONTHLY,
        allotmentCredits: 100n,
        overageCapCredits: null,
        rolloverPercent: 0,
        thresholdPercents: [80],
        negotiatedOverageRateMicroCents: null,
        dailyCutoffCredits: null,
        weeklyCutoffCredits: null,
        dailyWarningCredits: 50n,
        weeklyWarningCredits: 50n,
        prior: null,
      }),
    };
    const ledger = {
      periodBalance: jest
        .fn()
        .mockResolvedValueOnce({
          metering: CreditMeteringENUM.METERED,
          allotmentCredits: 0n,
          grantedCredits: 0n,
          spentMicro: 0n,
          heldMicro: 0n,
        })
        .mockResolvedValueOnce({
          metering: CreditMeteringENUM.METERED,
          allotmentCredits: 100n,
          grantedCredits: 100n,
          spentMicro: 85_000_000n,
          heldMicro: 0n,
        }),
    };
    const periodClose = { ensureAllotment: jest.fn().mockResolvedValue(true) };
    const usage = {
      manager: { query: jest.fn().mockResolvedValue([{ credit_pool_org_id: 'pool-org' }]) },
      createQueryBuilder: jest.fn(() => makeQb(String(85_000_000n))),
    };
    const reservations = { createQueryBuilder: jest.fn(() => makeQb('0')) };

    const svc = new CreditGateService(policy as never, ledger as never, usage as never, reservations as never, periodClose as never);
    const verdict = await svc.creditVerdict('child-org', now);

    expect(policy.getForOrg).toHaveBeenCalledWith('pool-org');
    expect(periodClose.ensureAllotment).toHaveBeenCalledWith('pool-org', now);
    expect(verdict.softCapExceeded).toBe(true);
    expect(verdict.warnings.map((w) => w.kind)).toEqual(['DAILY_WARNING', 'WEEKLY_WARNING', 'PERIOD_THRESHOLD']);
  });
});
