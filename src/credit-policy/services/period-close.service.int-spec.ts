import { Logger } from '@nestjs/common';
import { DataSource, type Repository } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { PlanKeyENUM } from '@redbricksoftware/token-svc-shared-dto/enums/planKey.enum';
import { SubscriptionStatusENUM } from '@redbricksoftware/token-svc-shared-dto/enums/subscriptionStatus.enum';
import { CreditOverageStatusENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditOverageStatus.enum';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CreditGrant } from '../../credit/entities/credit-grant.entity.js';
import { CreditPeriodClose } from '../../credit/entities/credit-period-close.entity.js';
import type { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { CreditMeteringENUM } from '../../credit/shared/credit-metering.enum.js';
import { readPeriodBalance } from '../../credit/shared/period-ledger.js';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { OrgSubscription } from '../../billing/entities/org-subscription.entity.js';
import { CreditOverage } from '../entities/credit-overage.entity.js';
import { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import { CreditPolicyService, type UpsertCreditPolicyInput } from './credit-policy.service.js';
import { CreditReservationService } from './credit-reservation.service.js';
import { PeriodCloseService, type PeriodCloseResult } from './period-close.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

let infra: { databaseUrl: string; redisUrl: string };
let ds: DataSource;
let svc: PeriodCloseService;
let policy: CreditPolicyService;
let grant: CreditGrantService;
let orgRepo: Repository<Organization>;
let grantRepo: Repository<CreditGrant>;
let usageRepo: Repository<UsageEvent>;
let overageRepo: Repository<CreditOverage>;
let orgSubRepo: Repository<OrgSubscription>;
let modelId: string;
let modelPriceId: string;
let orgId: string;

beforeAll(async () => {
  infra = await acquireIntInfra();
  ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
  await ds.initialize();
  await ds.runMigrations();

  orgRepo = ds.getRepository(Organization);
  grantRepo = ds.getRepository(CreditGrant);
  usageRepo = ds.getRepository(UsageEvent);
  overageRepo = ds.getRepository(CreditOverage);
  orgSubRepo = ds.getRepository(OrgSubscription);

  policy = new CreditPolicyService(ds.getRepository(OrgCreditPolicy));
  grant = new CreditGrantService(grantRepo);
  svc = new PeriodCloseService(ds, policy, grant, { currentOrNull: () => Promise.resolve(990_000n) } as unknown as CreditPricingService, orgSubRepo);

  // usage_events has the full FK chain (org + model + model_price) — reuse the
  // migration-seeded anthropic/claude-opus-5-6 model+price, same pattern as
  // credit-gate.service.int-spec.ts.
  const model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
  const modelPrice = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });
  modelId = model.id;
  modelPriceId = modelPrice.id;
}, 120_000);

afterAll(async () => {
  await ds?.destroy();
});

beforeEach(async () => {
  // credit_grants/usage_events/flow_compute_events/org_credit_policy/credit_overage
  // all FK organizations(id) — seed a fresh org per test so balances don't leak.
  const org = await orgRepo.save(orgRepo.create({ name: `period-close-test-${Math.random().toString(36).slice(2)}` }));
  orgId = org.id;
});

/** What the sweep of undelivered alerts will send. (token-svc-017-02) */
const notices = (): Promise<unknown[]> => ds.query(`SELECT period_key, spent_credits, allotment_credits, delivered_at FROM credit_alert_state WHERE org_id = $1 AND threshold_kind = 'OVERAGE_CLOSED'`, [orgId]);

/** Minimal valid usage_events row (full FK chain) with a caller-supplied occurredAt/creditsChargedMicro. */
function usageRow(occurredAt: Date, creditsChargedMicro: bigint) {
  return usageRepo.create({
    orgId,
    occurredAt,
    name: 'agent',
    description: null,
    modelId,
    modelPriceId,
    inputTokens: 100n,
    outputTokens: 50n,
    cacheWriteTokens: 0n,
    cacheReadTokens: 0n,
    costCents: 10n,
    idempotencyKey: null,
    metadata: null,
    creditsChargedMicro,
    billable: true,
  });
}

/** First instant after July: the moment July can close. */
const AUGUST = new Date('2026-08-01T00:00:00.000Z');
const { MONTHLY, QUARTERLY } = CreditBillingPeriodENUM;
const { PREPAID, POSTPAID } = BillingModeENUM;
const { PLAN_ALLOTMENT, TOP_UP, ROLLOVER, PROMO, ADJUSTMENT } = CreditGrantSourceENUM;

/** Terms in force since the start of July, whenever the suite runs. */
async function terms(over: UpsertCreditPolicyInput = {}): Promise<void> {
  await policy.upsert(orgId, { billingMode: PREPAID, billingPeriod: MONTHLY, allotmentCredits: 100n, rolloverPercent: 0, ...over });
  await ds.query(`UPDATE org_credit_policy SET billing_terms_set_at = '2026-07-01' WHERE org_id = $1`, [orgId]);
}

async function julyAllotment(amountCredits = 100n): Promise<CreditGrant> {
  const g = await grant.grant({ orgId, source: PLAN_ALLOTMENT, amountCredits, periodKey: '2026-07', expiresAt: AUGUST, idempotencyKey: `allotment:${orgId}:2026-07` });
  await grantRepo.update({ id: g.id }, { grantedAt: new Date('2026-07-01') }); // when a real one would have been granted
  return g;
}

/** A grant that never expires, backdated: granted_at otherwise follows the wall clock. */
async function standing(source: CreditGrantSourceENUM, amountCredits: bigint, at = '2026-07-05'): Promise<CreditGrant> {
  return grantRepo.save(grantRepo.create({ orgId, source, amountCredits, grantedAt: new Date(at), expiresAt: null, periodKey: null, metadata: {}, idempotencyKey: null }));
}

async function spend(credits: number, at = '2026-07-10'): Promise<void> {
  await usageRepo.save(usageRow(new Date(at), BigInt(credits * 1_000_000)));
}

async function subscription(over: Partial<OrgSubscription>): Promise<void> {
  await orgSubRepo.upsert({ organizationId: orgId, planKey: PlanKeyENUM.TEAM, ...over }, ['organizationId']);
}

async function drawn(g: CreditGrant): Promise<bigint> {
  const [row] = await ds.query<Array<{ n: string }>>(`SELECT COALESCE(SUM(credits), 0)::text AS n FROM credit_grant_draws WHERE grant_id = $1`, [g.id]);
  return BigInt(row.n);
}

const closes = (): Promise<CreditPeriodClose[]> => ds.getRepository(CreditPeriodClose).find({ where: { orgId }, order: { periodStart: 'ASC' } });
const grantsOf = (source: CreditGrantSourceENUM, periodKey?: string): Promise<CreditGrant[]> => grantRepo.find({ where: { orgId, source, ...(periodKey ? { periodKey } : {}) } });

/** Closes July and returns its result; fails when July is not the one period closed. */
async function closeJuly(): Promise<PeriodCloseResult> {
  const closed = await svc.closeThrough(orgId, AUGUST);
  expect(closed.map((c) => c.periodKey)).toEqual(['2026-07']);
  return closed[0];
}

describe('money table: one closed month', () => {
  interface Case {
    mode?: BillingModeENUM;
    cap?: bigint | null;
    rollover?: number;
    allotment?: bigint;
    topUp?: bigint;
    promo?: bigint;
    adjustment?: bigint;
    spent: number;
    expected: { overage?: bigint; rolledOut?: bigint; topUpDrawn?: bigint };
  }

  it.each<[string, Case]>([
    ['0% rollover: the unused allotment expires', { spent: 30, expected: {} }],
    ['25% rollover caps what carries (unused 70)', { rollover: 25, spent: 30, expected: { rolledOut: 25n } }],
    ['the percent is a cap, not a rate on the remainder', { rollover: 50, spent: 90, expected: { rolledOut: 10n } }],
    ['rollover cap rounds down', { rollover: 33, allotment: 10n, spent: 0, expected: { rolledOut: 3n } }],
    ['allotment spent, big top-up untouched: no rollover', { rollover: 50, topUp: 1000n, spent: 100, expected: { rolledOut: 0n } }],
    ['a standing top-up does not change the rollover', { rollover: 50, topUp: 1000n, spent: 70, expected: { rolledOut: 30n } }],
    ['postpaid: beyond the allotment is overage', { mode: POSTPAID, cap: 50n, spent: 130, expected: { overage: 30n } }],
    ['postpaid: overage exactly at the cap', { mode: POSTPAID, cap: 30n, spent: 130, expected: { overage: 30n } }],
    ['postpaid: overage never above the cap', { mode: POSTPAID, cap: 20n, spent: 150, expected: { overage: 20n } }],
    ['postpaid: without a cap all overage is billed (D30)', { mode: POSTPAID, cap: null, spent: 150, expected: { overage: 50n } }],
    ['postpaid: a sub-credit remainder is not billed', { mode: POSTPAID, cap: 50n, spent: 100.999999, expected: {} }],
    ['postpaid: a top-up reduces overage and is drawn', { mode: POSTPAID, cap: 50n, topUp: 20n, spent: 130, expected: { overage: 10n, topUpDrawn: 20n } }],
    ['postpaid: a promo grant counts (010-02)', { mode: POSTPAID, cap: 50n, promo: 30n, spent: 130, expected: {} }],
    ['postpaid: an ops adjustment counts (010-02)', { mode: POSTPAID, cap: 50n, adjustment: 25n, spent: 130, expected: { overage: 5n } }],
    ['postpaid: a clawback takes its credits away', { mode: POSTPAID, cap: 50n, adjustment: -10n, spent: 100, expected: { overage: 10n } }],
    ['prepaid: spend beyond the grants is never billed (011-01)', { mode: PREPAID, cap: 50n, spent: 150, expected: {} }],
    ['a top-up covers what the allotment does not', { topUp: 50n, spent: 120, expected: { topUpDrawn: 20n } }],
  ])('%s', async (_name, c) => {
    const allotment = c.allotment ?? 100n;
    await terms({ billingMode: c.mode ?? PREPAID, overageCapCredits: c.cap ?? null, rolloverPercent: c.rollover ?? 0, allotmentCredits: allotment });
    await julyAllotment(allotment);
    const topUp = c.topUp ? await standing(TOP_UP, c.topUp) : null;
    if (c.promo) await standing(PROMO, c.promo);
    if (c.adjustment) await standing(ADJUSTMENT, c.adjustment);
    await spend(c.spent);

    const r = await closeJuly();

    const { overage = 0n, rolledOut = 0n, topUpDrawn = 0n } = c.expected;
    expect(r).toMatchObject({ overageCredits: overage, rolledOutCredits: rolledOut, allotmentCredits: allotment, nextAllotmentGranted: true });
    expect((await overageRepo.find({ where: { orgId } })).map((o) => o.overageCredits)).toEqual(overage ? [overage] : []);
    expect(await notices()).toHaveLength(overage ? 1 : 0);
    expect((await grantsOf(ROLLOVER)).map((g) => [g.amountCredits, g.periodKey, g.expiresAt?.toISOString()])).toEqual(rolledOut ? [[rolledOut, '2026-08', '2026-09-01T00:00:00.000Z']] : []);
    if (topUp) expect(await drawn(topUp)).toBe(topUpDrawn);
    expect((await grantsOf(PLAN_ALLOTMENT, '2026-08')).map((g) => [g.amountCredits, g.expiresAt?.toISOString()])).toEqual([[allotment, '2026-09-01T00:00:00.000Z']]);
  });

  it('rollover carried in from the month before earns no rollover of its own', async () => {
    await terms({ rolloverPercent: 50 });
    await julyAllotment();
    const carried = await grant.grant({ orgId, source: ROLLOVER, amountCredits: 40n, periodKey: '2026-07', expiresAt: AUGUST });
    await spend(90);
    expect((await closeJuly()).rolledOutCredits).toBe(10n); // the 10 left of the allotment, none of the 40
    expect(await drawn(carried)).toBe(0n);
  });

  it('the overage row carries its close, its rate and the notification', async () => {
    await terms({ billingMode: POSTPAID, overageCapCredits: 50n, negotiatedOverageRateMicroCents: 1_200_000n });
    await julyAllotment();
    await spend(130);
    await closeJuly();

    const [close] = await closes();
    expect(await overageRepo.findOneByOrFail({ orgId })).toMatchObject({ status: CreditOverageStatusENUM.PENDING, billingMode: POSTPAID, closeId: close.id, rateMicroCents: 1_200_000n, periodKey: '2026-07' });
    expect(await notices()).toEqual([{ period_key: '2026-07', spent_credits: '30', allotment_credits: '100', delivered_at: null }]);
  });

  it('without a negotiated rate the overage is priced at the peg of the close', async () => {
    await terms({ billingMode: POSTPAID, overageCapCredits: 50n });
    await julyAllotment();
    await spend(130);
    await closeJuly();
    expect((await overageRepo.findOneByOrFail({ orgId })).rateMicroCents).toBe(990_000n);
  });
});

describe('a top-up is spent once (010-01)', () => {
  it('drains over the months and the rest carries over', async () => {
    await terms();
    await julyAllotment();
    const topUp = await standing(TOP_UP, 50n);
    await spend(120, '2026-07-10'); // 100 plan + 20 top-up
    await spend(125, '2026-08-10'); // 100 plan + 25 top-up
    await spend(130, '2026-09-10'); // 100 plan + the last 5; 25 uncovered

    const closed = await svc.closeThrough(orgId, new Date('2026-10-01'));

    expect(closed.map((c) => c.periodKey)).toEqual(['2026-07', '2026-08', '2026-09']);
    expect(await drawn(topUp)).toBe(50n);
    expect((await closes()).map((c) => c.uncoveredCredits)).toEqual([0n, 0n, 25n]);
    expect(await readPeriodBalance(ds.manager, orgId, new Date('2026-10-02'))).toMatchObject({ grantedCredits: 100n, spentMicro: 0n });
  });

  it('the spend check sees the same balance before and after the close', async () => {
    await terms();
    await julyAllotment();
    await grant.grant({ orgId, source: PLAN_ALLOTMENT, amountCredits: 100n, periodKey: '2026-08', expiresAt: new Date('2026-09-01'), idempotencyKey: `allotment:${orgId}:2026-08` });
    await standing(TOP_UP, 50n);
    await spend(130);

    const at = new Date('2026-08-01T00:10:00Z');
    const before = await readPeriodBalance(ds.manager, orgId, at);
    await svc.closeThrough(orgId, at);
    const after = await readPeriodBalance(ds.manager, orgId, at);

    expect(before.grantedCredits).toBe(120n);
    expect(after).toEqual(before);
  });
});

describe('each period closes once, after its last day (007-01, 010-03, 010-04, 009-01)', () => {
  it.each([
    ['its last millisecond', '2026-07-31T23:59:59.999Z', []],
    ['the first instant after it', '2026-08-01T00:00:00.000Z', ['2026-07']],
  ])('at %s', async (_name, now, expected) => {
    await terms({ billingMode: POSTPAID, overageCapCredits: 50n });
    await julyAllotment();
    await spend(130);
    expect((await svc.closeThrough(orgId, new Date(now))).map((c) => c.periodKey)).toEqual(expected);
    expect(await overageRepo.count({ where: { orgId } })).toBe(expected.length);
  });

  it('spend is attributed to the period it occurred in, at both edges', async () => {
    await terms();
    await ds.query(`UPDATE org_credit_policy SET billing_terms_set_at = '2026-06-01' WHERE org_id = $1`, [orgId]);
    await julyAllotment();
    await spend(1, '2026-06-30T23:59:59.999Z');
    await spend(2, '2026-07-01T00:00:00.000Z');
    await spend(4, '2026-07-31T23:59:59.999Z');
    await spend(8, '2026-08-01T00:00:00.000Z');
    const closed = await svc.closeThrough(orgId, AUGUST);
    expect(closed.map((c) => [c.periodKey, c.periodSpentCredits])).toEqual([
      ['2026-06', 1n],
      ['2026-07', 6n],
    ]);
  });

  it('a second run finds nothing to close and changes nothing', async () => {
    await terms({ billingMode: POSTPAID, overageCapCredits: 50n, rolloverPercent: 25 });
    await julyAllotment();
    await spend(130);
    await closeJuly();
    const before = await grantRepo.count({ where: { orgId } });

    expect(await svc.closeThrough(orgId, AUGUST)).toEqual([]);

    expect(await grantRepo.count({ where: { orgId } })).toBe(before);
    expect(await overageRepo.count({ where: { orgId } })).toBe(1);
    expect(await notices()).toHaveLength(1);
  });

  it('a closed period is not recomputed after the policy changes or late usage arrives', async () => {
    await terms({ billingMode: POSTPAID, overageCapCredits: 50n, rolloverPercent: 10 });
    await julyAllotment();
    await spend(110);
    await closeJuly();

    await policy.upsert(orgId, { allotmentCredits: 1000n, rolloverPercent: 100, overageCapCredits: 900n });
    await spend(40); // late: occurred in July, recorded after the close
    expect(await svc.closeThrough(orgId, new Date('2026-08-20'))).toEqual([]);

    expect((await overageRepo.findOneByOrFail({ orgId })).overageCredits).toBe(10n);
    expect(await grantsOf(ROLLOVER)).toHaveLength(0);
    // Kept, but neither billed nor moved into August.
    expect(await usageRepo.count({ where: { orgId } })).toBe(2);
    expect((await readPeriodBalance(ds.manager, orgId, new Date('2026-08-20'))).spentMicro).toBe(0n);
  });

  it('a lower allotment after a close without overage does not create one (009-01)', async () => {
    await terms({ billingMode: POSTPAID, overageCapCredits: 500n, allotmentCredits: 1000n });
    await julyAllotment(1000n);
    await spend(800);
    expect((await closeJuly()).overageCredits).toBe(0n);

    await policy.upsert(orgId, { allotmentCredits: 500n });
    await svc.closeThrough(orgId, new Date('2026-08-04'));
    expect(await overageRepo.count({ where: { orgId } })).toBe(0);
  });

  it('terms first set in August leave July alone: no rollover, no overage (009-01)', async () => {
    await spend(300);
    await terms({ billingMode: POSTPAID, overageCapCredits: 500n, rolloverPercent: 50 });
    await ds.query(`UPDATE org_credit_policy SET billing_terms_set_at = '2026-08-15' WHERE org_id = $1`, [orgId]);
    expect(await svc.closeThrough(orgId, new Date('2026-08-16'))).toEqual([]);
    expect(await grantsOf(ROLLOVER)).toHaveLength(0);
    expect(await overageRepo.count({ where: { orgId } })).toBe(0);
  });

  it.each([
    ['raised', 1000n],
    ['lowered', 10n],
  ])('rollover and overage come from the allotment granted for the period, not the one %s since', async (_name, today) => {
    await terms({ billingMode: POSTPAID, overageCapCredits: 50n, rolloverPercent: 50 });
    await julyAllotment();
    await spend(80);
    await policy.upsert(orgId, { allotmentCredits: today });
    expect(await closeJuly()).toMatchObject({ allotmentCredits: 100n, rolledOutCredits: 20n, overageCredits: 0n });
  });

  it('no overage is billed when the promised allotment was never granted for the period', async () => {
    await terms({ billingMode: POSTPAID, overageCapCredits: 50n });
    await spend(60);
    const closed = await svc.closeThrough(orgId, AUGUST);
    expect(closed.map((c) => c.overageCredits)).toEqual(closed.map(() => 0n));
    expect((await closes()).at(-1)?.uncoveredCredits).toBe(60n); // recorded for ops
  });

  it('changeTerms closes ended periods under the old terms first', async () => {
    await terms({ billingMode: POSTPAID, overageCapCredits: 50n });
    await ds.query(`UPDATE org_credit_policy SET billing_terms_set_at = now() - interval '45 days' WHERE org_id = $1`, [orgId]);
    await svc.changeTerms(orgId, { billingMode: PREPAID });
    const done = await closes();
    expect(done.length).toBeGreaterThan(0);
    expect(done.every((c) => c.billingMode === POSTPAID)).toBe(true);
    expect((await policy.getForOrg(orgId)).billingMode).toBe(PREPAID);
  });

  it('correcting terms does not first grant the current period at the terms being corrected', async () => {
    await policy.upsert(orgId, { allotmentCredits: 10_000n }); // written, not granted yet
    await svc.changeTerms(orgId, { allotmentCredits: 1_000n });
    await svc.closeThrough(orgId);
    expect((await grantsOf(PLAN_ALLOTMENT)).map((g) => g.amountCredits)).toEqual([1_000n]);
  });

  it('quarterly periods close on the quarter', async () => {
    await terms({ billingPeriod: QUARTERLY, rolloverPercent: 50 });
    await grant.grant({ orgId, source: PLAN_ALLOTMENT, amountCredits: 100n, periodKey: '2026-Q3', expiresAt: new Date('2026-10-01'), idempotencyKey: `allotment:${orgId}:2026-Q3` });
    await spend(40);

    expect(await svc.closeThrough(orgId, new Date('2026-09-30T23:59:59.999Z'))).toEqual([]);
    expect(await svc.closeThrough(orgId, new Date('2026-10-01'))).toMatchObject([{ periodKey: '2026-Q3', rolledOutCredits: 50n }]);
    expect((await grantsOf(ROLLOVER)).map((g) => [g.periodKey, g.expiresAt?.toISOString()])).toEqual([['2026-Q4', '2027-01-01T00:00:00.000Z']]);
    expect((await grantsOf(PLAN_ALLOTMENT, '2026-Q4'))[0].expiresAt?.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('crash half way and concurrency', () => {
  it('a close that dies after its first writes leaves nothing behind, and the next run repeats it', async () => {
    await terms({ billingMode: POSTPAID, overageCapCredits: 50n, rolloverPercent: 25 });
    await julyAllotment();
    const topUp = await standing(TOP_UP, 10n);
    await spend(130);
    const spy = jest.spyOn(grant, 'grantDetailed').mockRejectedValueOnce(new Error('connection lost'));

    await expect(svc.closeThrough(orgId, AUGUST)).rejects.toThrow('connection lost');
    spy.mockRestore();
    expect(await closes()).toHaveLength(0);
    expect(await overageRepo.count({ where: { orgId } })).toBe(0);
    expect(await drawn(topUp)).toBe(0n);
    expect(await notices()).toHaveLength(0);

    expect((await closeJuly()).overageCredits).toBe(20n);
    expect(await drawn(topUp)).toBe(10n);
    expect(await notices()).toHaveLength(1);
  });

  it('two closes at once: one closes, the other finds it done', async () => {
    await terms({ billingMode: POSTPAID, overageCapCredits: 50n });
    await julyAllotment();
    const topUp = await standing(TOP_UP, 10n);
    await spend(130);

    const runs = await Promise.all([1, 2, 3, 4].map(() => svc.closeThrough(orgId, AUGUST)));

    expect(runs.flat().map((c) => c.periodKey)).toEqual(['2026-07']);
    expect(await drawn(topUp)).toBe(10n);
    expect(await overageRepo.count({ where: { orgId } })).toBe(1);
    expect(await grantsOf(PLAN_ALLOTMENT, '2026-08')).toHaveLength(1);
    expect(await notices()).toHaveLength(1);
  });

  it('reserves racing a close and a clawback never hold more than the balance', async () => {
    // Real clock: reserve() and clawbacks always act on the current period.
    const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    const lastMonth = new Date(monthStart.getTime() - 86_400_000);
    await terms({ allotmentCredits: 0n });
    await ds.query(`UPDATE org_credit_policy SET billing_terms_set_at = $2 WHERE org_id = $1`, [orgId, lastMonth]);
    await standing(TOP_UP, 50n, lastMonth.toISOString());
    await spend(20, lastMonth.toISOString()); // 30 left

    const reservations = new CreditReservationService(ds, ds.getRepository(CreditReservation), policy, orgSubRepo, svc);
    const attempts = Array.from({ length: 8 }, () => reservations.reserve(orgId, '5000000'));
    const clawback = grant.grant({ orgId, source: ADJUSTMENT, amountCredits: -10n }).then(
      () => 10n,
      () => 0n,
    );
    const [granted, taken] = await Promise.all([Promise.all(attempts), clawback, svc.closeThrough(orgId)]);

    const held = BigInt(granted.filter((g) => g.reservationId !== null).length) * 5n;
    expect(held + taken).toBe(30n); // everything that was left, and not one credit more
    expect(await closes()).toHaveLength(1);
  });
});

describe('rollover forfeiture (F2/F3)', () => {
  const S = SubscriptionStatusENUM;
  const marker = { amountCredits: 0n, metadata: { forfeited: true } };

  it.each<[string, Partial<OrgSubscription> | null, boolean]>([
    ['ACTIVE keeps it', { status: S.ACTIVE }, false],
    ['no subscription row keeps it', null, false],
    ['CANCELED forfeits', { status: S.CANCELED }, true],
    ['SUSPENDED part-way through keeps it (one extra period)', { status: S.SUSPENDED, suspendedAt: new Date('2026-07-15') }, false],
    ['SUSPENDED for the whole period forfeits', { status: S.SUSPENDED, suspendedAt: new Date('2026-07-01') }, true],
    ['SUSPENDED before the column existed keeps it', { status: S.SUSPENDED, suspendedAt: null }, false],
  ])('%s', async (_name, sub, forfeited) => {
    await terms({ rolloverPercent: 50 });
    await julyAllotment();
    await spend(30);
    if (sub) await subscription(sub);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await closeJuly();
    const line = expect.stringMatching(new RegExp(`rollover forfeited org=${orgId} periodKey=2026-07 credits=50 `)) as unknown;
    expect(warn.mock.calls).toEqual(forfeited ? [[line]] : []);
    warn.mockClear();

    const rollovers = await grantsOf(ROLLOVER);
    expect(rollovers).toHaveLength(1);
    expect(rollovers[0]).toMatchObject({ idempotencyKey: `rollover:${orgId}:2026-07`, ...(forfeited ? marker : { amountCredits: 50n }) });

    // Whatever happens to the subscription next, the closed period stays as it was.
    await subscription({ status: forfeited ? S.ACTIVE : S.CANCELED, suspendedAt: null });
    await svc.closeThrough(orgId, AUGUST);
    expect(await grantsOf(ROLLOVER)).toEqual(rollovers);
    expect(warn).not.toHaveBeenCalled(); // and it is not reported again
    warn.mockRestore();
  });

  it('a failed subscription lookup keeps the rollover', async () => {
    await terms({ rolloverPercent: 50 });
    await julyAllotment();
    const spy = jest.spyOn(orgSubRepo, 'findOneBy').mockRejectedValue(new Error('db down'));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await svc.closeThrough(orgId, AUGUST);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`lookup failed org=${orgId} .*failing open .*db down`)));
    warn.mockRestore();
    spy.mockRestore();
    expect((await grantsOf(ROLLOVER)).map((g) => g.amountCredits)).toEqual([50n]);
  });
});

describe('unpaid trial (006-01, 007-03)', () => {
  it.each<[string, Partial<OrgSubscription>, number]>([
    ['a trial that has not paid gets no plan allotment', { status: SubscriptionStatusENUM.TRIALING, trialEndsAt: new Date('2026-08-05') }, 0],
    ['a paid subscription does', { status: SubscriptionStatusENUM.ACTIVE, trialEndsAt: new Date('2026-07-20'), activatedAt: new Date('2026-07-20') }, 1],
    ['an org without a Stripe trial does', { status: SubscriptionStatusENUM.TRIALING, trialEndsAt: null }, 1],
  ])('%s', async (_name, sub, allotments) => {
    await terms();
    await subscription(sub);
    await svc.closeThrough(orgId, new Date('2026-08-02'));
    expect(await grantsOf(PLAN_ALLOTMENT, '2026-08')).toHaveLength(allotments);
  });

  it('an expired, unpaid trial stays limited instead of becoming unmetered', async () => {
    await grant.grant({ orgId, source: PLAN_ALLOTMENT, amountCredits: 50n, expiresAt: new Date('2026-07-15'), metadata: { trial: true } });
    expect(await readPeriodBalance(ds.manager, orgId, new Date('2026-07-20'))).toMatchObject({ metering: CreditMeteringENUM.METERED, grantedCredits: 0n });
  });
});
