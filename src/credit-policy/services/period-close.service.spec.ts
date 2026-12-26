import { UnprocessableEntityException } from '@nestjs/common';
import {
  BillingModeENUM,
  CreditBillingPeriodENUM,
  CreditGrantSourceENUM,
  CreditOverageStatusENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import type { DataSource, EntityManager } from 'typeorm';
import { CreditMeteringENUM } from '../../credit/shared/credit-metering.enum.js';
import type { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import type { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { OVERAGE_CLOSED } from '../../alerts/entities/credit-alert-state.entity.js';
import type { CreditPolicyService, ResolvedCreditPolicy } from './credit-policy.service.js';
import { PeriodCloseService } from './period-close.service.js';

function makePolicy(overrides: Partial<ResolvedCreditPolicy> = {}): ResolvedCreditPolicy {
  return {
    orgId: 'org-1',
    billingMode: BillingModeENUM.PREPAID,
    billingPeriod: CreditBillingPeriodENUM.MONTHLY,
    allotmentCredits: 1000n,
    overageCapCredits: null,
    rolloverPercent: 25,
    thresholdPercents: [80, 95],
    negotiatedOverageRateMicroCents: null,
    dailyCutoffCredits: null,
    weeklyCutoffCredits: null,
    dailyWarningCredits: null,
    weeklyWarningCredits: null,
    isDefault: false,
    metering: CreditMeteringENUM.METERED,
    prior: null,
    ...overrides,
  };
}

interface MockLedgerRow {
  billing_period?: CreditBillingPeriodENUM | null;
  prior_period?: CreditBillingPeriodENUM | null;
  prior_until?: Date | null;
  terms_set_at?: Date | null;
  settled_until?: Date | null;
  metering?: CreditMeteringENUM | null;
  changes?: Array<{ metered: boolean; at: number }> | null;
  limit_changes?: Array<{ at: number; paid: boolean | null; mode: BillingModeENUM | null; cap: string | null; rate: string | null }> | null;
  grants?: Array<{
    id: string;
    source: CreditGrantSourceENUM;
    amount: string;
    drawn: string;
    granted: number;
    expires: number | null;
    key: string | null;
    trial: boolean;
  }> | null;
}

function makeEm(opts: {
  ledgerRows?: MockLedgerRow[];
  spendRows?: Array<Array<{ spent: string; held: string }>>;
  invoicedOverage?: string;
  overageInsertResult?: Array<{ id: string }>;
  onQuery?: (sql: string, params?: unknown[]) => unknown;
}) {
  const savedCloses: unknown[] = [];
  const insertedDraws: unknown[] = [];
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  let ledgerIdx = 0;
  let spendIdx = 0;

  const em = {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (opts.onQuery) {
        const custom = opts.onQuery(sql, params);
        if (custom !== undefined) return custom;
      }
      if (sql.includes('pg_advisory_xact_lock')) return [];
      if (sql.includes('FROM org_credit_policy') && sql.includes('settled_until')) {
        const row = opts.ledgerRows?.[Math.min(ledgerIdx++, (opts.ledgerRows?.length ?? 1) - 1)] ?? {};
        return [
          {
            billing_period: CreditBillingPeriodENUM.MONTHLY,
            prior_period: null,
            prior_until: null,
            terms_set_at: null,
            settled_until: null,
            metering: CreditMeteringENUM.METERED,
            changes: null,
            limit_changes: null,
            grants: null,
            ...row,
          },
        ];
      }
      if (sql.includes('WITH r AS')) {
        return opts.spendRows?.[Math.min(spendIdx++, (opts.spendRows?.length ?? 1) - 1)] ?? [{ spent: '0', held: '0' }];
      }
      if (sql.includes('COALESCE(SUM(overage_credits), 0)')) {
        return [{ n: opts.invoicedOverage ?? '0' }];
      }
      if (sql.includes('INSERT INTO credit_overage')) {
        return opts.overageInsertResult ?? [{ id: 'ov-1' }];
      }
      if (sql.includes('INSERT INTO credit_alert_state')) {
        return [];
      }
      return [];
    }),
    getRepository: jest.fn((entity: { name?: string }) => {
      if (entity?.name === 'CreditPeriodClose') {
        return {
          create: jest.fn((data: unknown) => data),
          save: jest.fn(async (data: Record<string, unknown>) => {
            savedCloses.push(data);
            return { id: `close-${savedCloses.length}`, ...data };
          }),
        };
      }
      if (entity?.name === 'CreditGrantDraw') {
        return {
          insert: jest.fn(async (rows: unknown[]) => {
            insertedDraws.push(...rows);
          }),
        };
      }
      return {};
    }),
  } as unknown as EntityManager;

  return { em, savedCloses, insertedDraws, queries };
}

function makeService(opts: {
  em: EntityManager;
  policy?: ResolvedCreditPolicy;
  peg?: bigint | null;
}) {
  const ds = {
    manager: opts.em,
    transaction: jest.fn(async (_iso: string, fn: (em: EntityManager) => Promise<unknown>) => fn(opts.em)),
  } as unknown as DataSource;

  const policy = {
    getForOrg: jest.fn().mockResolvedValue(opts.policy ?? makePolicy()),
    writeTerms: jest.fn(async (_em: EntityManager, _orgId: string, change: Record<string, unknown>) =>
      makePolicy({ ...(opts.policy ?? {}), ...change }),
    ),
  } as unknown as jest.Mocked<CreditPolicyService>;

  const grantSvc = {
    grant: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<CreditGrantService>;

  const pricing = {
    currentOrNull: jest.fn().mockResolvedValue(opts.peg ?? 500n),
  } as unknown as jest.Mocked<CreditPricingService>;

  return { svc: new PeriodCloseService(ds, policy, grantSvc, pricing), ds, policy, grantSvc, pricing };
}

describe('PeriodCloseService', () => {
  it('closeThrough closes ended periods, computes rollover, and grants next allotment', async () => {
    const janStart = new Date('2026-01-01T00:00:00.000Z');
    const febStart = new Date('2026-02-01T00:00:00.000Z');
    const marStart = new Date('2026-03-01T00:00:00.000Z');

    const janGrant = {
      id: 'g-jan',
      source: CreditGrantSourceENUM.PLAN_ALLOTMENT,
      amount: '1000',
      drawn: '0',
      granted: janStart.getTime() * 1000,
      expires: febStart.getTime(),
      key: '2026-01',
      trial: false,
    };

    const { em, savedCloses, insertedDraws } = makeEm({
      ledgerRows: [
        // 1st call: closeNext sees Jan ended
        { terms_set_at: janStart, settled_until: null, grants: [janGrant] },
        // grantAllotment inside closeNext for Feb
        { terms_set_at: janStart, settled_until: febStart, grants: [janGrant] },
        // 2nd closeNext sees nothing ended
        { terms_set_at: janStart, settled_until: febStart, grants: [janGrant] },
        // final grantAllotment in closeThrough
        {
          terms_set_at: janStart,
          settled_until: febStart,
          grants: [
            janGrant,
            {
              id: 'g-feb',
              source: CreditGrantSourceENUM.PLAN_ALLOTMENT,
              amount: '1000',
              drawn: '0',
              granted: febStart.getTime() * 1000,
              expires: marStart.getTime(),
              key: '2026-02',
              trial: false,
            },
          ],
        },
      ],
      spendRows: [[{ spent: String(400_000_000n), held: '0' }]],
    });

    const { svc, grantSvc } = makeService({
      em,
      policy: makePolicy({ allotmentCredits: 1000n, rolloverPercent: 25 }),
    });

    const closed = await svc.closeThrough('org-1', new Date('2026-02-05T00:00:00.000Z'));

    expect(closed).toHaveLength(1);
    expect(closed[0]).toEqual({
      periodKey: '2026-01',
      periodSpentCredits: 400n,
      allotmentCredits: 1000n,
      rolledOutCredits: 250n, // min(600 unused, 25% of 1000)
      overageCredits: 0n,
      nextAllotmentGranted: true,
    });
    expect(savedCloses).toHaveLength(1);
    expect(insertedDraws).toEqual([{ orgId: 'org-1', closeId: 'close-1', grantId: 'g-jan', credits: 400n }]);
    // Rollover grant + next allotment grant
    expect(grantSvc.grant).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        source: CreditGrantSourceENUM.ROLLOVER,
        amountCredits: 250n,
        periodKey: '2026-02',
        idempotencyKey: 'rollover:org-1:2026-01',
      }),
      em,
    );
    expect(grantSvc.grant).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        source: CreditGrantSourceENUM.PLAN_ALLOTMENT,
        amountCredits: 1000n,
        periodKey: '2026-02',
      }),
      em,
    );
  });

  it('records billable overage and alert state for postpaid orgs when plan covered the period', async () => {
    const janStart = new Date('2026-01-01T00:00:00.000Z');
    const febStart = new Date('2026-02-01T00:00:00.000Z');
    const janGrant = {
      id: 'g-jan',
      source: CreditGrantSourceENUM.PLAN_ALLOTMENT,
      amount: '100',
      drawn: '0',
      granted: janStart.getTime() * 1000,
      expires: febStart.getTime(),
      key: '2026-01',
      trial: false,
    };

    const { em, queries } = makeEm({
      ledgerRows: [
        { terms_set_at: janStart, settled_until: null, grants: [janGrant] },
        { terms_set_at: janStart, settled_until: febStart, grants: [janGrant] },
        { terms_set_at: janStart, settled_until: febStart, grants: [janGrant] },
      ],
      spendRows: [[{ spent: String(250_000_000n), held: '0' }]],
      invoicedOverage: '20',
      overageInsertResult: [{ id: 'ov-1' }],
    });

    const { svc } = makeService({
      em,
      policy: makePolicy({
        billingMode: BillingModeENUM.POSTPAID,
        allotmentCredits: 100n,
        overageCapCredits: null,
        rolloverPercent: 0,
      }),
      peg: 777n,
    });

    const closed = await svc.closeEnded('org-1', new Date('2026-02-02T00:00:00.000Z'));

    expect(closed[0].overageCredits).toBe(130n); // 150 uncovered - 20 already invoiced
    const alertCall = queries.find((q) => q.sql.includes('INSERT INTO credit_alert_state'));
    expect(alertCall?.params).toEqual(['org-1', '2026-01', OVERAGE_CLOSED, '130', '100']);
    const overageCall = queries.find((q) => q.sql.includes('INSERT INTO credit_overage'));
    expect(overageCall?.params?.[5]).toBe(BillingModeENUM.POSTPAID);
    expect(overageCall?.params?.[6]).toBe(CreditOverageStatusENUM.PENDING);
    expect(overageCall?.params?.[8]).toBe('777');
  });

  it('skips billing overage when plan allotment was never granted for that period', async () => {
    const janStart = new Date('2026-01-01T00:00:00.000Z');
    const febStart = new Date('2026-02-01T00:00:00.000Z');

    const { em, queries } = makeEm({
      ledgerRows: [
        { terms_set_at: janStart, settled_until: null, grants: [] },
        { terms_set_at: janStart, settled_until: febStart, grants: [] },
        { terms_set_at: janStart, settled_until: febStart, grants: [] },
      ],
      spendRows: [[{ spent: String(50_000_000n), held: '0' }]],
    });

    const { svc } = makeService({
      em,
      policy: makePolicy({
        billingMode: BillingModeENUM.POSTPAID,
        allotmentCredits: 100n,
        overageCapCredits: null,
      }),
    });

    const closed = await svc.closeEnded('org-1', new Date('2026-02-02T00:00:00.000Z'));
    expect(closed[0].overageCredits).toBe(0n);
    expect(queries.some((q) => q.sql.includes('INSERT INTO credit_overage'))).toBe(false);
  });

  it('returns 0 overage when invoiced already covers the run-up', async () => {
    const janStart = new Date('2026-01-01T00:00:00.000Z');
    const febStart = new Date('2026-02-01T00:00:00.000Z');
    const janGrant = {
      id: 'g-jan',
      source: CreditGrantSourceENUM.PLAN_ALLOTMENT,
      amount: '100',
      drawn: '0',
      granted: janStart.getTime() * 1000,
      expires: febStart.getTime(),
      key: '2026-01',
      trial: false,
    };

    const { em, queries } = makeEm({
      ledgerRows: [
        { terms_set_at: janStart, settled_until: null, grants: [janGrant] },
        { terms_set_at: janStart, settled_until: febStart, grants: [janGrant] },
        { terms_set_at: janStart, settled_until: febStart, grants: [janGrant] },
      ],
      spendRows: [[{ spent: String(150_000_000n), held: '0' }]],
      invoicedOverage: '50',
    });

    const { svc } = makeService({
      em,
      policy: makePolicy({
        billingMode: BillingModeENUM.POSTPAID,
        allotmentCredits: 100n,
        overageCapCredits: null,
      }),
    });

    const closed = await svc.closeEnded('org-1', new Date('2026-02-02T00:00:00.000Z'));
    expect(closed[0].overageCredits).toBe(0n);
    expect(queries.some((q) => q.sql.includes('INSERT INTO credit_overage'))).toBe(false);
  });

  it('does not insert alert state when credit_overage conflict skipped insert', async () => {
    const janStart = new Date('2026-01-01T00:00:00.000Z');
    const febStart = new Date('2026-02-01T00:00:00.000Z');
    const janGrant = {
      id: 'g-jan',
      source: CreditGrantSourceENUM.PLAN_ALLOTMENT,
      amount: '100',
      drawn: '0',
      granted: janStart.getTime() * 1000,
      expires: febStart.getTime(),
      key: '2026-01',
      trial: false,
    };

    const { em, queries } = makeEm({
      ledgerRows: [
        { terms_set_at: janStart, settled_until: null, grants: [janGrant] },
        { terms_set_at: janStart, settled_until: febStart, grants: [janGrant] },
        { terms_set_at: janStart, settled_until: febStart, grants: [janGrant] },
      ],
      spendRows: [[{ spent: String(150_000_000n), held: '0' }]],
      overageInsertResult: [],
    });

    const { svc } = makeService({
      em,
      policy: makePolicy({ billingMode: BillingModeENUM.POSTPAID, allotmentCredits: 100n, overageCapCredits: null }),
      peg: null,
    });

    const closed = await svc.closeEnded('org-1', new Date('2026-02-02T00:00:00.000Z'));
    expect(closed[0].overageCredits).toBe(50n);
    expect(queries.some((q) => q.sql.includes('INSERT INTO credit_alert_state'))).toBe(false);
  });

  it('changeTerms retries if an ended window appears, then writes terms and grants allotment increase', async () => {
    const now = new Date();
    const curStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const prevStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const nextStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

    const { em } = makeEm({
      ledgerRows: [
        // assertTermsLeaveALimit
        { terms_set_at: curStart, grants: [] },
        // 1st closeEnded
        { terms_set_at: curStart, grants: [] },
        // 1st write tx sees ended window
        { terms_set_at: prevStart, grants: [] },
        // 2nd closeEnded
        { terms_set_at: curStart, grants: [] },
        // 2nd write tx sees no ended window
        { terms_set_at: curStart, grants: [] },
        // grantAllotment after writeTerms
        {
          terms_set_at: curStart,
          grants: [
            {
              id: 'g-cur',
              source: CreditGrantSourceENUM.PLAN_ALLOTMENT,
              amount: '500',
              drawn: '0',
              granted: curStart.getTime() * 1000,
              expires: nextStart.getTime(),
              key: `${curStart.getUTCFullYear()}-${String(curStart.getUTCMonth() + 1).padStart(2, '0')}`,
              trial: false,
            },
          ],
        },
      ],
    });

    const { svc, policy, grantSvc } = makeService({
      em,
      policy: makePolicy({ allotmentCredits: 500n }),
    });

    const updated = await svc.changeTerms('org-1', { allotmentCredits: 1000n });
    expect(updated.allotmentCredits).toBe(1000n);
    expect(policy.writeTerms).toHaveBeenCalledTimes(1);
    expect(grantSvc.grant).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCredits: 500n, // delta increase 1000 - 500
        idempotencyKey: expect.stringContaining(':to:1000'),
      }),
      em,
    );
  });

  it('assertTermsLeaveALimit throws 422 when metered org would lose all credit limits with no live grant', async () => {
    const { em } = makeEm({
      ledgerRows: [{ metering: CreditMeteringENUM.METERED, grants: [] }],
    });
    const { svc } = makeService({
      em,
      policy: makePolicy({ billingMode: BillingModeENUM.PREPAID, allotmentCredits: 1000n }),
    });

    await expect(svc.assertTermsLeaveALimit('org-1', { allotmentCredits: 0n })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
  });

  it('assertTermsLeaveALimit allows zeroing allotment when unmetered or live grant exists', async () => {
    const future = new Date(Date.now() + 86_400_000);
    const { em: emUnmetered } = makeEm({
      ledgerRows: [{ metering: CreditMeteringENUM.UNMETERED, grants: [] }],
    });
    const { svc: svcUnmetered } = makeService({
      em: emUnmetered,
      policy: makePolicy({ allotmentCredits: 1000n }),
    });
    await expect(svcUnmetered.assertTermsLeaveALimit('org-1', { allotmentCredits: 0n })).resolves.toBeUndefined();

    const { em: emLiveGrant } = makeEm({
      ledgerRows: [
        {
          metering: CreditMeteringENUM.METERED,
          grants: [
            {
              id: 'g-live',
              source: CreditGrantSourceENUM.TOP_UP,
              amount: '100',
              drawn: '0',
              granted: Date.now() * 1000,
              expires: future.getTime(),
              key: null,
              trial: false,
            },
          ],
        },
      ],
    });
    const { svc: svcLiveGrant } = makeService({
      em: emLiveGrant,
      policy: makePolicy({ allotmentCredits: 1000n }),
    });
    await expect(svcLiveGrant.assertTermsLeaveALimit('org-1', { allotmentCredits: 0n })).resolves.toBeUndefined();
  });

  it('ensureAllotment returns false for past period and true for current period when allotment > 0', async () => {
    const { em } = makeEm({ ledgerRows: [{ grants: [] }] });
    const { svc, grantSvc } = makeService({ em, policy: makePolicy({ allotmentCredits: 200n }) });

    expect(await svc.ensureAllotment('org-1', new Date('2020-01-15T00:00:00.000Z'))).toBe(false);
    expect(grantSvc.grant).not.toHaveBeenCalled();

    expect(await svc.ensureAllotment('org-1', new Date())).toBe(true);
    expect(grantSvc.grant).toHaveBeenCalledTimes(1);
  });

  it('grantAllotment returns false when allotmentCredits is 0', async () => {
    const { em } = makeEm({ ledgerRows: [{ grants: [] }] });
    const { svc, grantSvc } = makeService({ em, policy: makePolicy({ allotmentCredits: 0n }) });

    expect(await svc.ensureAllotment('org-1', new Date())).toBe(false);
    expect(grantSvc.grant).not.toHaveBeenCalled();
  });
});
