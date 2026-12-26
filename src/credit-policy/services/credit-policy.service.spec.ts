import type { EntityManager, Repository } from 'typeorm';
import { BillingModeENUM, CreditBillingPeriodENUM, CreditOutagePolicyENUM } from '@redbricksoftware/token-svc-sdk/types';
import {
  CreditPolicyService,
  allotmentMissing,
  overageAllowance,
  periodAllotment,
} from './credit-policy.service.js';
import { CreditCheckUnavailableException } from '../exceptions/creditCheckUnavailable.exception.js';
import { CreditMeteringENUM } from '../../credit/shared/credit-metering.enum.js';
import type { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';

function pgError(code: string, message = 'pg error'): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function makePolicyRow(overrides: Partial<OrgCreditPolicy> = {}): OrgCreditPolicy {
  return {
    orgId: 'org-1',
    billingMode: BillingModeENUM.POSTPAID,
    billingPeriod: CreditBillingPeriodENUM.MONTHLY,
    allotmentCredits: 1000n,
    overageCapCredits: 500n,
    rolloverPercent: 10,
    thresholdPercents: [80, 95],
    negotiatedOverageRateMicroCents: 250n,
    dailyCutoffCredits: 100n,
    weeklyCutoffCredits: 400n,
    dailyWarningCredits: 80n,
    weeklyWarningCredits: 300n,
    outagePolicy: CreditOutagePolicyENUM.FAIL_OPEN,
    degradedCapCreditsMicro: 50_000n,
    metering: CreditMeteringENUM.METERED,
    priorTerms: null,
    priorTermsUntil: null,
    billingTermsSetAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as OrgCreditPolicy;
}

describe('credit-policy helpers', () => {
  it('allotmentMissing checks metered and shortfall', () => {
    expect(allotmentMissing({ allotmentCredits: 500n }, { metering: CreditMeteringENUM.METERED, allotmentCredits: 200n })).toBe(true);
    expect(allotmentMissing({ allotmentCredits: 500n }, { metering: CreditMeteringENUM.UNMETERED, allotmentCredits: 200n })).toBe(false);
    expect(allotmentMissing({ allotmentCredits: 500n }, { metering: CreditMeteringENUM.METERED, allotmentCredits: 500n })).toBe(false);
  });

  it('periodAllotment returns max of policy and granted', () => {
    expect(periodAllotment({ allotmentCredits: 500n }, { allotmentCredits: 200n })).toBe(500n);
    expect(periodAllotment({ allotmentCredits: 200n }, { allotmentCredits: 500n })).toBe(500n);
  });

  it('overageAllowance handles prepaid, postpaid capped, postpaid uncapped, and unpaid', () => {
    expect(overageAllowance({ billingMode: BillingModeENUM.PREPAID, overageCapCredits: 100n })).toBe(0n);
    expect(overageAllowance({ billingMode: BillingModeENUM.POSTPAID, overageCapCredits: 100n })).toBe(100n);
    expect(overageAllowance({ billingMode: BillingModeENUM.POSTPAID, overageCapCredits: null }, true)).toBeNull();
    expect(overageAllowance({ billingMode: BillingModeENUM.POSTPAID, overageCapCredits: null }, false)).toBe(0n);
  });
});

describe('CreditPolicyService.getForOrg (unit)', () => {
  function makeSvc(findOne: jest.Mock) {
    const repo = { findOne } as unknown as Repository<OrgCreditPolicy>;
    return new CreditPolicyService(repo);
  }

  it('returns the default unmetered policy when no row exists (unchanged behavior)', async () => {
    const svc = makeSvc(jest.fn().mockResolvedValue(null));
    const resolved = await svc.getForOrg('org-1');
    expect(resolved.isDefault).toBe(true);
    expect(resolved.allotmentCredits).toBe(0n);
  });

  it('maps stored row including prior terms', async () => {
    const until = new Date('2026-03-01T00:00:00.000Z');
    const row = makePolicyRow({
      priorTerms: {
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.ANNUALLY,
        allotmentCredits: '2000',
        overageCapCredits: null,
        rolloverPercent: 0,
        negotiatedOverageRateMicroCents: '99',
      },
      priorTermsUntil: until,
    });
    const svc = makeSvc(jest.fn().mockResolvedValue(row));
    const resolved = await svc.getForOrg('org-1');
    expect(resolved.isDefault).toBe(false);
    expect(resolved.prior).toEqual({
      until,
      terms: {
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.ANNUALLY,
        allotmentCredits: 2000n,
        overageCapCredits: null,
        rolloverPercent: 0,
        negotiatedOverageRateMicroCents: 99n,
      },
    });
  });

  // RES-TOK-3: this is the FIRST DB read on both CreditGateService.creditVerdict
  // and CreditReservationService.reserve()'s call paths — the audit's explicit
  // credit-policy.service.ts:80-100 line reference.
  it('surfaces an infra-class DB failure as CreditCheckUnavailableException (503 CREDIT_CHECK_UNAVAILABLE)', async () => {
    const svc = makeSvc(jest.fn().mockRejectedValue(pgError('08006', 'connection failure')));
    await expect(svc.getForOrg('org-1')).rejects.toBeInstanceOf(CreditCheckUnavailableException);
  });

  it('rethrows a query/constraint error UNCHANGED (stays an unclassified 500 downstream)', async () => {
    const constraintErr = pgError('42601', 'syntax error');
    const svc = makeSvc(jest.fn().mockRejectedValue(constraintErr));
    await expect(svc.getForOrg('org-1')).rejects.toBe(constraintErr);
  });
});

describe('CreditPolicyService mutations (unit)', () => {
  function makeEm(opts: { row?: OrgCreditPolicy | null; affected?: number; changeRow?: Record<string, unknown> | null } = {}) {
    const qb = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: opts.affected ?? 1 }),
    };
    const insert = jest.fn().mockResolvedValue(undefined);
    const findOne = jest.fn().mockResolvedValue(opts.changeRow !== undefined ? opts.changeRow : (opts.row ?? makePolicyRow()));
    const findOneByOrFail = jest.fn().mockResolvedValue(opts.row ?? makePolicyRow());
    const em = {
      query: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn().mockReturnValue(qb),
      getRepository: jest.fn(() => ({ findOne, findOneByOrFail, insert })),
    } as unknown as EntityManager;
    return { em, qb, insert, findOne, findOneByOrFail };
  }

  function makeRepo(em: EntityManager, exists = true) {
    return {
      existsBy: jest.fn().mockResolvedValue(exists),
      manager: {
        transaction: jest.fn(async (...args: unknown[]) => {
          const fn = (typeof args[0] === 'function' ? args[0] : args[1]) as (e: EntityManager) => Promise<unknown>;
          return fn(em);
        }),
        getRepository: em.getRepository,
      },
    } as unknown as Repository<OrgCreditPolicy>;
  }

  it('upsert updates billing terms and starts metering when terms field present', async () => {
    const { em, qb } = makeEm();
    const svc = new CreditPolicyService(makeRepo(em));

    const res = await svc.upsert('org-1', { allotmentCredits: 2500n, dailyWarningCredits: undefined });
    expect(res.orgId).toBe('org-1');
    expect(em.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE org_credit_policy SET metering'), expect.any(Array));
    expect(qb.set).toHaveBeenCalledWith(expect.objectContaining({ allotmentCredits: 2500n, priorTerms: null, priorTermsUntil: null }));
  });

  it('upsert skips startMetering when only operational caps/thresholds are updated', async () => {
    const { em } = makeEm();
    const svc = new CreditPolicyService(makeRepo(em));

    await svc.upsert('org-1', { dailyCutoffCredits: 50n });
    expect(em.query).toHaveBeenCalledTimes(1); // ensureRow only
  });

  it('writeTerms records credit_limit_changes when overage terms change', async () => {
    const { em, qb } = makeEm({ row: makePolicyRow({ billingMode: BillingModeENUM.POSTPAID, overageCapCredits: 500n }) });
    const svc = new CreditPolicyService(makeRepo(em));

    await svc.writeTerms(em, 'org-1', { billingMode: BillingModeENUM.PREPAID, overageCapCredits: 0n }, new Date('2026-02-01T00:00:00.000Z'), true);
    expect(em.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO credit_limit_changes'), expect.any(Array));
    expect(qb.execute).toHaveBeenCalled();
  });

  it('hasBillingTerms delegates to existsBy', async () => {
    const { em } = makeEm();
    const svc = new CreditPolicyService(makeRepo(em, true));
    expect(await svc.hasBillingTerms('org-1')).toBe(true);
  });

  it('seedBillingTerms returns true when row had no terms, false otherwise', async () => {
    const em1 = makeEm({ affected: 1 });
    expect(
      await new CreditPolicyService(makeRepo(em1.em)).seedBillingTerms('org-1', {
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.MONTHLY,
        allotmentCredits: 100n,
        overageCapCredits: null,
        rolloverPercent: 0,
        negotiatedOverageRateMicroCents: null,
      }),
    ).toBe(true);

    const em2 = makeEm({ affected: 0 });
    expect(
      await new CreditPolicyService(makeRepo(em2.em)).seedBillingTerms('org-1', {
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.MONTHLY,
        allotmentCredits: 100n,
        overageCapCredits: null,
        rolloverPercent: 0,
        negotiatedOverageRateMicroCents: null,
      }),
    ).toBe(false);
  });

  it('setMetering records audit row only when state actually changes', async () => {
    const changed = makeEm({ affected: 1 });
    expect(await new CreditPolicyService(makeRepo(changed.em)).setMetering('org-1', false, 'comp', 'admin-1')).toBe(true);
    expect(changed.insert).toHaveBeenCalledWith({ orgId: 'org-1', metered: false, reason: 'comp', changedBy: 'admin-1' });

    const unchanged = makeEm({ affected: 0 });
    expect(await new CreditPolicyService(makeRepo(unchanged.em)).setMetering('org-1', true, 'noop', 'admin-1')).toBe(false);
    expect(unchanged.insert).not.toHaveBeenCalled();
  });

  it('getLatestMeteringChange maps row or returns null', async () => {
    const empty = makeEm({ changeRow: null });
    expect(await new CreditPolicyService(makeRepo(empty.em)).getLatestMeteringChange('org-1')).toBeNull();

    const changedAt = new Date('2026-02-01T00:00:00.000Z');
    const found = makeEm({ changeRow: { metered: false, reason: 'vip', changedBy: 'admin', changedAt } });
    expect(await new CreditPolicyService(makeRepo(found.em)).getLatestMeteringChange('org-1')).toEqual({
      metered: false,
      reason: 'vip',
      changedBy: 'admin',
      changedAt,
    });
  });
});
