import { CanActivate } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { AdminCreditPolicyController } from './admin-credit-policy.controller.js';
import { CreditGateService } from '../services/credit-gate.service.js';
import { PeriodCloseService } from '../services/period-close.service.js';
import { CreditPolicyService, type ResolvedCreditPolicy } from '../services/credit-policy.service.js';

const noopGuard: CanActivate = { canActivate: () => true };
const ORG = '11111111-1111-1111-1111-111111111111';

/**
 * FLUX-UX-1 C1 — velocity caps through the write surface.
 *
 * The landmine these guard: the four velocity fields must NOT join
 * BILLING_TERMS_FIELDS. If they did, every velocity-cap write against an
 * unconfigured org would 422 — breaking the exact org-facing form the columns
 * exist to back, and reproducing the FLUX-UX-3 failure mode one layer down.
 */
describe('AdminCreditPolicyController.updatePolicy — FLUX-UX-1 C1 velocity caps', () => {
  let controller: AdminCreditPolicyController;
  let changeTerms: jest.Mock;
  let getForOrg: jest.Mock;
  let getLatestMeteringChange: jest.Mock;
  let upsert: jest.Mock;

  const unconfiguredPolicy: ResolvedCreditPolicy = {
    orgId: ORG,
    billingMode: BillingModeENUM.PREPAID,
    billingPeriod: CreditBillingPeriodENUM.MONTHLY,
    allotmentCredits: 0n,
    overageCapCredits: null,
    rolloverPercent: 0,
    thresholdPercents: [80, 95],
    negotiatedOverageRateMicroCents: null,
    dailyCutoffCredits: null,
    weeklyCutoffCredits: null,
    dailyWarningCredits: null,
    weeklyWarningCredits: null,
    isDefault: true,
    prior: null,
  };

  beforeEach(async () => {
    getForOrg = jest.fn().mockResolvedValue(unconfiguredPolicy);
    getLatestMeteringChange = jest.fn().mockResolvedValue(null);
    upsert = jest.fn().mockImplementation((_org: string, partial: Record<string, unknown>) => Promise.resolve({ ...unconfiguredPolicy, ...partial, isDefault: false }));
    changeTerms = jest.fn().mockResolvedValue(unconfiguredPolicy);
    const m: TestingModule = await Test.createTestingModule({
      controllers: [AdminCreditPolicyController],
      providers: [
        { provide: CreditGateService, useValue: {} },
        { provide: CreditPolicyService, useValue: { getForOrg, getLatestMeteringChange, upsert } },
        { provide: PeriodCloseService, useValue: { changeTerms } },
      ],
    })
      .overrideGuard(AdminApiKeyGuard)
      .useValue(noopGuard)
      .overrideGuard(ApiKeyThrottlerGuard)
      .useValue(noopGuard)
      .compile();
    controller = m.get(AdminCreditPolicyController);
  });

  it('LANDMINE: a velocity-cap-only write on an UNCONFIGURED org is written directly, past the 422 guard', async () => {
    const result = await controller.updatePolicy(ORG, { dailyCutoffCredits: '250', weeklyCutoffCredits: '1000' });
    expect(upsert).toHaveBeenCalledTimes(1);
    // Only changeTerms can refuse (422). If a velocity field ever joins
    // BILLING_TERMS_FIELDS this call goes there and this assertion is the tripwire.
    expect(changeTerms).not.toHaveBeenCalled();
    expect(result.dailyCutoffCredits).toBe('250');
    expect(result.weeklyCutoffCredits).toBe('1000');
  });

  it('LANDMINE: warning fields are equally exempt from the 422 guard', async () => {
    await controller.updatePolicy(ORG, { dailyWarningCredits: '200', weeklyWarningCredits: '800' });
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(changeTerms).not.toHaveBeenCalled();
  });

  it('converts each velocity field to bigint and passes it to upsert', async () => {
    await controller.updatePolicy(ORG, { dailyCutoffCredits: '250', weeklyCutoffCredits: '1000', dailyWarningCredits: '200', weeklyWarningCredits: '800' });
    expect(upsert).toHaveBeenCalledWith(ORG, expect.objectContaining({ dailyCutoffCredits: 250n, weeklyCutoffCredits: 1000n, dailyWarningCredits: 200n, weeklyWarningCredits: 800n }));
  });

  it('null clears a cap, and is passed through as null rather than dropped', async () => {
    await controller.updatePolicy(ORG, { dailyCutoffCredits: null });
    expect(upsert).toHaveBeenCalledWith(ORG, expect.objectContaining({ dailyCutoffCredits: null }));
  });

  it('an omitted velocity field is not written at all (partial merge keeps the stored value)', async () => {
    await controller.updatePolicy(ORG, { dailyCutoffCredits: '250' });
    const partial = (upsert.mock.calls as unknown as Array<[string, Record<string, unknown>]>)[0][1];
    expect(partial).toHaveProperty('dailyCutoffCredits');
    expect(partial).not.toHaveProperty('weeklyCutoffCredits');
    expect(partial).not.toHaveProperty('dailyWarningCredits');
    expect(partial).not.toHaveProperty('weeklyWarningCredits');
  });

  it('a velocity cap bundled WITH a billing term goes through the guarded path', async () => {
    await controller.updatePolicy(ORG, { allotmentCredits: '1000', dailyCutoffCredits: '250' });
    expect(changeTerms).toHaveBeenCalledWith(ORG, { allotmentCredits: 1000n, dailyCutoffCredits: 250n });
    expect(upsert).not.toHaveBeenCalled();
  });

  it('the GET surface reports the stored caps', async () => {
    getForOrg.mockResolvedValue({ ...unconfiguredPolicy, isDefault: false, dailyCutoffCredits: 250n, weeklyCutoffCredits: 1000n });
    const result = await controller.getPolicy(ORG);
    expect(result.dailyCutoffCredits).toBe('250');
    expect(result.weeklyCutoffCredits).toBe('1000');
    expect(result.dailyWarningCredits).toBeNull();
    expect(result.meteringReason).toBeNull();
    expect(result.meteringChangedAt).toBeNull();
    expect(result.meteringChangedBy).toBeNull();
  });

  it('the GET surface exposes the latest metering status and audit reason', async () => {
    const changedAt = new Date('2026-12-25T23:11:08.000Z');
    getForOrg.mockResolvedValue({ ...unconfiguredPolicy, isDefault: false, metering: 'UNMETERED' });
    getLatestMeteringChange.mockResolvedValue({
      metered: false,
      reason: 'QA and testing',
      changedBy: 'key-123',
      changedAt,
    });
    const result = await controller.getPolicy(ORG);
    expect(result).toMatchObject({
      metering: 'UNMETERED',
      meteringReason: 'QA and testing',
      meteringChangedAt: '2026-12-25T23:11:08.000Z',
      meteringChangedBy: 'key-123',
    });
  });
});
