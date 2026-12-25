import { CreditMeteringENUM } from '../../credit/shared/credit-metering.enum.js';
import { jest } from '@jest/globals';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditGateService } from './credit-gate.service.js';
import { CreditCheckUnavailableException } from '../exceptions/creditCheckUnavailable.exception.js';

const orgId = '11111111-1111-1111-1111-111111111111';

function pgError(code: string, message = 'pg error'): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

/**
 * Minimal chainable QueryBuilder mock matching spentMicroBetween's
 * `.select().where().andWhere().getRawOne()` usage.
 *
 * A plain string answers every call with the same sum (the pre-velocity
 * behaviour). An ARRAY answers successive calls in order, with the last entry
 * repeating, since creditVerdict queries the same repo once per velocity window.
 */
function makeQueryBuilderRepo(sum: string | string[]) {
  const sums = Array.isArray(sum) ? sum : [sum];
  let call = 0;
  const qb = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getRawOne: jest.fn<() => Promise<{ sum: string }>>().mockImplementation(() => {
      const value = sums[Math.min(call, sums.length - 1)];
      call += 1;
      return Promise.resolve({ sum: value });
    }),
  };
  return { createQueryBuilder: jest.fn(() => qb), qb };
}

interface Overrides {
  policyResolved?: Record<string, unknown>;
  grantedCredits?: bigint;
  usageSum?: string | string[];
  flowComputeSum?: string | string[];
  heldSum?: string | string[];
  sub?: unknown;
  subsThrows?: Error;
}

/**
 * F2 (2026-07-11, Task 4): unit-level construction (mocked Repository/service
 * deps), companion to credit-gate.service.int-spec.ts's real-Postgres
 * coverage of the pre-existing CREDITS cutoff math. This file adds the 5th
 * ctor arg (`Repository<OrgSubscription>`) and covers the BILLING predicate
 * added to creditVerdict.
 */
function makeGate(overrides: Overrides = {}) {
  const policy = {
    getForOrg: jest.fn<() => Promise<unknown>>().mockResolvedValue(
      overrides.policyResolved ?? {
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.MONTHLY,
        allotmentCredits: 100n,
        overageCapCredits: null,
        isDefault: false,
      },
    ),
  };
  // The billing period's figures come from the shared period ledger, in one
  // call; the repos below only answer the day/week velocity windows. A sum given
  // as an array is [period, ...windows]; a plain string answers both.
  const first = (sum: string | string[] | undefined): bigint => BigInt((Array.isArray(sum) ? sum[0] : sum) ?? '0');
  const windows = (sum: string | string[] | undefined): string | string[] => (Array.isArray(sum) && sum.length > 1 ? sum.slice(1) : (sum ?? '0'));
  const grantedCredits = overrides.grantedCredits ?? 100n;
  const ledger = {
    periodBalance: jest.fn<() => Promise<unknown>>().mockResolvedValue({
      metering: grantedCredits > 0n ? CreditMeteringENUM.METERED : CreditMeteringENUM.NONE,
      allotmentGranted: true,
      grantedCredits,
      spentMicro: first(overrides.usageSum) + first(overrides.flowComputeSum),
      heldMicro: first(overrides.heldSum),
    }),
  };
  const usage = makeQueryBuilderRepo(windows(overrides.usageSum));
  const reservations = makeQueryBuilderRepo(windows(overrides.heldSum));
  const gate = new CreditGateService(policy as never, ledger as never, usage as never, reservations as never, { ensureAllotment: jest.fn() } as never);
  return { gate, policy, ledger, usage, flowCompute: usage, subsRepo: { findOneBy: jest.fn() }, reservations };
}

describe('CreditGateService.creditVerdict', () => {
  it('sanity: configured org with credit headroom and no subscription row proceeds, blockedBy=null', async () => {
    const { gate } = makeGate();
    const v = await gate.creditVerdict(orgId);
    expect(v.configured).toBe(true);
    expect(v.canProceed).toBe(true);
    expect(v.blockedBy).toBeNull();
  });

  it('CREDITS still blocks when spend exceeds the effective limit', async () => {
    const { gate } = makeGate({ usageSum: '150000000' }); // 150 credits spent vs 100 allotment
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(false);
    expect(v.blockedBy).toBe('CREDITS');
  });

  it('FLUX-UX-3 correction C5: a policy row alone (say, alert thresholds) does not make a never-metered org configured, so it fails open rather than blocking every run', async () => {
    const { gate } = makeGate({
      policyResolved: {
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.MONTHLY,
        allotmentCredits: 0n,
        overageCapCredits: null,
        isDefault: false,
      },
      grantedCredits: 0n,
    });
    const v = await gate.creditVerdict(orgId);
    expect(v.configured).toBe(false);
    expect(v.canProceed).toBe(true);
    expect(v.blockedBy).toBeNull();
  });

  it('org with real grants proceeds/blocks purely on credit math, unaffected by the C5 fix', async () => {
    const { gate } = makeGate({
      policyResolved: {
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.MONTHLY,
        allotmentCredits: 100n,
        overageCapCredits: null,
        isDefault: false,
      },
      grantedCredits: 100n,
    });
    const v = await gate.creditVerdict(orgId);
    expect(v.configured).toBe(true);
    expect(v.canProceed).toBe(true);
  });

  it('reads the balance once, from the shared ledger definition', async () => {
    const { gate, ledger } = makeGate();
    await gate.creditVerdict(orgId);
    expect(ledger.periodBalance).toHaveBeenCalledTimes(1);
    expect(ledger.periodBalance).toHaveBeenCalledWith(orgId, expect.any(Date));
  });

  it('creditgatese-1-2/1-3: sub-credit boundary — 0.5 spent + 0.5 held against a 1-credit limit blocks (agreeing with reserve()), even though the floored display shows headroom', async () => {
    // floor(0.5)+floor(0.5)=0 read as "0 of 1 used" pre-fix and wrongly proceeded;
    // the exact sum 500_000+500_000 = 1_000_000 >= 1_000_000 micro-limit blocks,
    // matching reserve()'s `spent+held+amount > effectiveLimitMicro`.
    const { gate } = makeGate({ grantedCredits: 1n, usageSum: '500000', heldSum: '500000' });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(false);
    expect(v.blockedBy).toBe('CREDITS');
    // DISPLAY balances remain floored separately and unchanged by the gate fix.
    expect(v.spentCredits).toBe(0n);
    expect(v.remainingCredits).toBe(1n);
  });

  it('creditgatese-1-2: a genuine sub-credit remainder UNDER the limit still proceeds (negative control: the exact gate is not just "always block")', async () => {
    // 0.5 spent + 0.4 held = 900_000 micro < 1_000_000 → real headroom remains.
    const { gate } = makeGate({ grantedCredits: 1n, usageSum: '500000', heldSum: '400000' });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(true);
    expect(v.blockedBy).toBeNull();
  });
});

/**
 * FLUX-UX-1 C1 — daily/weekly velocity caps.
 *
 * The repo mocks answer successive calls in order. creditVerdict takes the
 * billing period from the ledger, then queries each repo once per configured
 * velocity window (day before week), so an array of sums maps to
 * [period, day, week].
 */
describe('CreditGateService.creditVerdict — velocity caps', () => {
  /** A configured org (real grants) with plenty of billing-period headroom, so only the velocity caps can bind. */
  function velocityPolicy(caps: { dailyCutoffCredits?: bigint | null; weeklyCutoffCredits?: bigint | null }) {
    return {
      billingMode: BillingModeENUM.PREPAID,
      billingPeriod: CreditBillingPeriodENUM.MONTHLY,
      allotmentCredits: 1000n,
      overageCapCredits: null,
      isDefault: false,
      dailyCutoffCredits: null,
      weeklyCutoffCredits: null,
      ...caps,
    };
  }

  it('blocks on the daily cutoff with billing-period headroom to spare, and names DAY', async () => {
    // period 10 credits spent of 1000 granted; day window also 10, against a cutoff of 10.
    const { gate } = makeGate({ policyResolved: velocityPolicy({ dailyCutoffCredits: 10n }), grantedCredits: 1000n, usageSum: '10000000' });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(false);
    expect(v.blockedBy).toBe('CREDITS');
    expect(v.boundWindow).toBe('DAY');
    // The period figures are untouched by the velocity refusal — the org really
    // does still have 990 credits of monthly headroom.
    expect(v.remainingCredits).toBe(990n);
  });

  it('proceeds when the day window is one credit under its cutoff (boundary: breach is >=, not >)', async () => {
    const { gate } = makeGate({ policyResolved: velocityPolicy({ dailyCutoffCredits: 10n }), grantedCredits: 1000n, usageSum: '9000000' });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(true);
    expect(v.boundWindow).toBeNull();
  });

  it('blocks on the weekly cutoff when the daily one still has headroom, and names WEEK', async () => {
    // [period 20, day 5, week 20] credits; daily cutoff 100 (clear), weekly 20 (breached).
    const { gate } = makeGate({
      policyResolved: velocityPolicy({ dailyCutoffCredits: 100n, weeklyCutoffCredits: 20n }),
      grantedCredits: 1000n,
      usageSum: ['20000000', '5000000', '20000000'],
    });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(false);
    expect(v.blockedBy).toBe('CREDITS');
    expect(v.boundWindow).toBe('WEEK');
  });

  it('names PERIOD when the billing-period limit binds and the velocity windows do not', async () => {
    // [period 150, day 1] credits against 100 granted and a 1000/day cutoff.
    const { gate } = makeGate({ policyResolved: velocityPolicy({ dailyCutoffCredits: 1000n }), grantedCredits: 100n, usageSum: ['150000000', '1000000'] });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(false);
    expect(v.blockedBy).toBe('CREDITS');
    expect(v.boundWindow).toBe('PERIOD');
  });

  it('names the NARROWEST window when the day cap and the billing period are both breached', async () => {
    // [period 150, day 150] credits: 100 granted AND a 10/day cutoff — both bind.
    const { gate } = makeGate({ policyResolved: velocityPolicy({ dailyCutoffCredits: 10n }), grantedCredits: 100n, usageSum: '150000000' });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(false);
    expect(v.boundWindow).toBe('DAY');
  });

  it('treats a ZERO daily cutoff as a real "spend nothing today" cap', async () => {
    const { gate } = makeGate({ policyResolved: velocityPolicy({ dailyCutoffCredits: 0n }), grantedCredits: 1000n, usageSum: '0' });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(false);
    expect(v.boundWindow).toBe('DAY');
  });

  it('counts outstanding holds against the day window, not just recorded spend', async () => {
    // 0 spent today but 10 credits held today, against a 10/day cutoff.
    const { gate } = makeGate({ policyResolved: velocityPolicy({ dailyCutoffCredits: 10n }), grantedCredits: 1000n, usageSum: '0', heldSum: ['0', '10000000'] });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(false);
    expect(v.boundWindow).toBe('DAY');
  });

  it('an org with NO caps set behaves exactly as before — same verdict AND no extra window queries', async () => {
    const { gate, usage, flowCompute, reservations } = makeGate({ policyResolved: velocityPolicy({}), grantedCredits: 1000n, usageSum: '10000000' });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(true);
    expect(v.boundWindow).toBeNull();
    // The negative control that makes "no behaviour change for uncapped orgs"
    // a fact rather than a claim: no velocity window is measured.
    expect(usage.createQueryBuilder).not.toHaveBeenCalled();
    expect(flowCompute.createQueryBuilder).not.toHaveBeenCalled();
    expect(reservations.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('LANDMINE (C5): a velocity cap does NOT make a never-metered org configured — it stays unmetered and the windows are never measured', async () => {
    const { gate, usage } = makeGate({
      policyResolved: {
        billingMode: BillingModeENUM.PREPAID,
        billingPeriod: CreditBillingPeriodENUM.MONTHLY,
        allotmentCredits: 0n,
        overageCapCredits: null,
        isDefault: false,
        // A cap the org would blow through instantly, if it counted for anything.
        dailyCutoffCredits: 1n,
        weeklyCutoffCredits: 1n,
      },
      grantedCredits: 0n,
      usageSum: '999000000',
    });
    const v = await gate.creditVerdict(orgId);
    expect(v.configured).toBe(false);
    expect(v.canProceed).toBe(true);
    expect(v.blockedBy).toBeNull();
    expect(v.boundWindow).toBeNull();
    // A velocity cap must not be a back door to enforcement on an org that
    // credits do not limit.
    expect(usage.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('measures only the window whose cutoff is set (weekly-only org measures one window, not two)', async () => {
    const { gate, usage } = makeGate({ policyResolved: velocityPolicy({ weeklyCutoffCredits: 500n }), grantedCredits: 1000n, usageSum: '10000000' });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(true);
    expect(usage.createQueryBuilder).toHaveBeenCalledTimes(1); // the week
  });

  it('deduplicates day velocity queries when both dailyCutoffCredits and dailyWarningCredits are set', async () => {
    const { gate, usage } = makeGate({
      policyResolved: {
        ...velocityPolicy({ dailyCutoffCredits: 500n }),
        dailyWarningCredits: 100n,
      },
      grantedCredits: 1000n,
      usageSum: ['200000000', '150000000'],
    });
    const v = await gate.creditVerdict(orgId);
    expect(v.canProceed).toBe(true);
    expect(v.warnings).toEqual([{ kind: 'DAILY_WARNING', window: 'DAY', used: '150', limit: '100' }]);
    expect(usage.createQueryBuilder).toHaveBeenCalledTimes(1);
  });
});

/**
 * RES-TOK-3: a total DB outage on the credit-check read path (previously an
 * accidental generic 500 via GlobalExceptionFilter) now surfaces as a
 * distinct, retryable 503 CREDIT_CHECK_UNAVAILABLE — but ONLY for a
 * connection-class failure, and NEVER for the narrow org_subscriptions
 * fail-open (which must stay exactly as it was).
 */
describe('CreditGateService.creditVerdict — RES-TOK-3 infra-outage classification', () => {
  it('a connection-class failure in the ledger read surfaces as 503 CREDIT_CHECK_UNAVAILABLE', async () => {
    const { gate, ledger } = makeGate();
    ledger.periodBalance.mockRejectedValue(pgError('08006', 'connection failure'));
    await expect(gate.creditVerdict(orgId)).rejects.toBeInstanceOf(CreditCheckUnavailableException);
  });

  it('a connection-class failure in a velocity window read (usage repo) surfaces as 503 CREDIT_CHECK_UNAVAILABLE', async () => {
    const { gate, usage } = makeGate({ policyResolved: { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, overageCapCredits: null, isDefault: false, dailyCutoffCredits: 10n } });
    usage.qb.getRawOne.mockRejectedValue(pgError('57P01', 'admin_shutdown'));
    await expect(gate.creditVerdict(orgId)).rejects.toBeInstanceOf(CreditCheckUnavailableException);
  });

  it('a connection-class failure from policy.getForOrg (already classified at its own source) passes through as the SAME 503, not double-wrapped', async () => {
    const { gate, policy } = makeGate();
    const already = new CreditCheckUnavailableException(pgError('08006'));
    policy.getForOrg.mockRejectedValue(already);
    let caught: unknown;
    try {
      await gate.creditVerdict(orgId);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(already);
  });

  it('a query/constraint error (NOT connection-class) stays an unclassified error, unchanged — negative control proving this is not "always 503 on any failure"', async () => {
    const { gate, ledger } = makeGate();
    const constraintErr = pgError('42601', 'syntax error');
    ledger.periodBalance.mockRejectedValue(constraintErr);
    await expect(gate.creditVerdict(orgId)).rejects.toBe(constraintErr);
  });

  it('the narrow org_subscriptions fail-open is UNCHANGED even for a connection-class error — creditVerdict still resolves canProceed:true, no BILLING block, no 503', async () => {
    const { gate } = makeGate({ subsThrows: pgError('08006', 'connection failure') });
    const v = await gate.creditVerdict(orgId);
    expect(v.blockedBy).not.toBe('BILLING');
    expect(v.canProceed).toBe(true);
  });
});
