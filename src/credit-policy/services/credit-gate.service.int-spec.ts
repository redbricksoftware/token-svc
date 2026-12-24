import { randomUUID } from 'node:crypto';
import { DataSource, type Repository } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { PlanKeyENUM } from '@redbricksoftware/token-svc-shared-dto/enums/planKey.enum';
import { SubscriptionStatusENUM } from '@redbricksoftware/token-svc-shared-dto/enums/subscriptionStatus.enum';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CreditGrant } from '../../credit/entities/credit-grant.entity.js';
import { CreditReservation } from '../../credit/entities/credit-reservation.entity.js';
import { FlowComputeEvent } from '../../credit/entities/flow-compute-event.entity.js';
import { OrgSubscription } from '../../billing/entities/org-subscription.entity.js';
import { CreditLedgerService } from '../../credit/services/credit-ledger.service.js';
import { resolveBillingPeriod } from '../../shared/credit-period.helpers.js';
import { CreditPolicyService } from './credit-policy.service.js';
import { PeriodCloseService } from './period-close.service.js';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { CreditGateService } from './credit-gate.service.js';
import { CreditReservationService } from './credit-reservation.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

let infra: { databaseUrl: string; redisUrl: string };
let ds: DataSource;
let svc: CreditGateService;
let reservation: CreditReservationService;
let policy: CreditPolicyService;
let orgRepo: Repository<Organization>;
let grantRepo: Repository<CreditGrant>;
let usageRepo: Repository<UsageEvent>;
let flowComputeRepo: Repository<FlowComputeEvent>;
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
  flowComputeRepo = ds.getRepository(FlowComputeEvent);
  orgSubRepo = ds.getRepository(OrgSubscription);

  const ledger = new CreditLedgerService(ds);
  policy = new CreditPolicyService(ds.getRepository(OrgCreditPolicy));
  const periodClose = new PeriodCloseService(ds, policy, new CreditGrantService(grantRepo), { currentOrNull: () => Promise.resolve(null) } as never, orgSubRepo);
  svc = new CreditGateService(policy, ledger, usageRepo, flowComputeRepo, orgSubRepo, ds.getRepository(CreditReservation), periodClose);
  // creditgatese-1-2/1-3: the atomic counterpart whose exact-micro gate the
  // advisory must agree with. Constructed against the SAME real DB so the two
  // gates are cross-checked at a sub-credit boundary, not just asserted apart.
  reservation = new CreditReservationService(ds, ds.getRepository(CreditReservation), policy, orgSubRepo, periodClose);

  // usage_events has the full FK chain (org + model + model_price) — reuse the
  // migration-seeded anthropic/claude-opus-5-6 model+price, same pattern as
  // credit-ledger.service.int-spec.ts.
  const model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
  const modelPrice = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });
  modelId = model.id;
  modelPriceId = modelPrice.id;
}, 120_000);

afterAll(async () => {
  await ds?.destroy();
});

beforeEach(async () => {
  // credit_grants/usage_events/flow_compute_events/org_credit_policy.org_id
  // all FK organizations(id) — seed a fresh org per test so balances don't
  // leak across tests.
  const org = await orgRepo.save(orgRepo.create({ name: `credit-gate-test-${randomUUID()}` }));
  orgId = org.id;
});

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

it('PREPAID: canProceed until the balance hits 0, then blockedBy=CREDITS', async () => {
  await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n });
  const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
  await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd }));

  // spend 40 credits this period
  await usageRepo.save(usageRow(new Date(), 40_000_000n));
  let v = await svc.creditVerdict(orgId);
  expect(v.remainingCredits).toBe(60n);
  expect(v.canProceed).toBe(true);

  // spend the rest
  await usageRepo.save(usageRow(new Date(), 60_000_000n));
  v = await svc.creditVerdict(orgId);
  expect(v.remainingCredits).toBe(0n);
  expect(v.canProceed).toBe(false);
  expect(v.blockedBy).toBe('CREDITS');
});

it('POSTPAID: runs past allotment up to the overage cap, then blocks', async () => {
  await policy.upsert(orgId, { billingMode: BillingModeENUM.POSTPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n, overageCapCredits: 20n });
  const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
  await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd }));

  await usageRepo.save(usageRow(new Date(), 110_000_000n)); // 110 credits
  let v = await svc.creditVerdict(orgId);
  expect(v.effectiveLimitCredits).toBe(120n); // 100 + 20 cap
  expect(v.canProceed).toBe(true); // 110 < 120

  await usageRepo.save(usageRow(new Date(), 15_000_000n)); // +15 = 125
  v = await svc.creditVerdict(orgId);
  expect(v.canProceed).toBe(false);
  expect(v.blockedBy).toBe('CREDITS');
});

it('spend from a PRIOR period does not count against the current period (reset)', async () => {
  await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n });
  const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
  await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd }));

  await usageRepo.save(usageRow(new Date('2020-01-15T00:00:00.000Z'), 90_000_000n));
  const v = await svc.creditVerdict(orgId, new Date());
  expect(v.spentCredits).toBe(0n); // prior-period spend excluded
  expect(v.remainingCredits).toBe(100n);
});

it('unconfigured org (no policy row, no grants) is configured=false -> canProceed', async () => {
  const v = await svc.creditVerdict('00000000-0000-0000-0000-000000000000');
  expect(v.configured).toBe(false);
  expect(v.canProceed).toBe(true);
});

it('includes flow_compute_events in the period-scoped spend', async () => {
  await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 10n });
  const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
  await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 10n, periodKey, expiresAt: periodEnd }));
  await flowComputeRepo.save(
    flowComputeRepo.create({
      orgId,
      flowRunId: randomUUID(),
      durationMs: 600_000n,
      creditsChargedMicro: 4_000_000n,
      occurredAt: new Date(),
    }),
  );

  const v = await svc.creditVerdict(orgId);
  expect(v.spentCredits).toBe(4n);
  expect(v.remainingCredits).toBe(6n);
});

it('F2/F3: CANCELED org past its currentPeriodEnd with remaining credits is blocked BILLING; flipping currentPeriodEnd to the future lets it proceed', async () => {
  await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n });
  const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
  await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd }));
  // no usage -> the full 100-credit allotment remains; without the F2/F3
  // billing cutoff this org would otherwise canProceed on credit math alone.

  const orgSub = await orgSubRepo.save(orgSubRepo.create({ organizationId: orgId, planKey: PlanKeyENUM.TEAM, status: SubscriptionStatusENUM.CANCELED, currentPeriodEnd: new Date('2020-01-01T00:00:00.000Z') }));

  let v = await svc.creditVerdict(orgId);
  expect(v.remainingCredits).toBe(100n);
  expect(v.canProceed).toBe(false);
  expect(v.blockedBy).toBe('BILLING');

  // Flip currentPeriodEnd into the future — F3: a CANCELED org still spends
  // normally through the period it already paid for.
  await orgSubRepo.update(orgSub.id, { currentPeriodEnd: new Date(Date.now() + 86_400_000) });
  v = await svc.creditVerdict(orgId);
  expect(v.canProceed).toBe(true);
  expect(v.blockedBy).toBeNull();
});

// TOK-BUG-002 (read side): an outstanding held reservation must subtract from
// the advisory verdict's remainingCredits AND be able to flip canProceed:false
// in states where spend alone would fit — otherwise a dashboard/advisory read
// over-reports available credit and disagrees with what reserve() would refuse.
async function insertHeldReservation(amountCreditsMicro: string, status: 'held' | 'released' | 'consumed' = 'held') {
  const { periodStart, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
  await ds.query(`INSERT INTO credit_reservations (org_id, amount_credits_micro, status, period_start, period_end, expires_at) VALUES ($1, $2, $3, $4, $5, $5)`, [orgId, amountCreditsMicro, status, periodStart, periodEnd]);
}

it('TOK-BUG-002: a held reservation reduces remainingCredits and blocks canProceed near the cap', async () => {
  await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n });
  const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
  await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd }));
  await usageRepo.save(usageRow(new Date(), 30_000_000n)); // 30 spent (fits on its own)
  await insertHeldReservation('70000000'); // 70 held → spent+held = 100 == cap

  const v = await svc.creditVerdict(orgId);
  expect(v.spentCredits).toBe(30n);
  expect(v.remainingCredits).toBe(0n); // 100 - 30 spent - 70 held
  expect(v.canProceed).toBe(false); // 30 + 70 not < 100
  expect(v.blockedBy).toBe('CREDITS');
});

it('TOK-BUG-002: a released/consumed reservation no longer reduces remaining', async () => {
  await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n });
  const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
  await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd }));
  await usageRepo.save(usageRow(new Date(), 30_000_000n));
  await insertHeldReservation('70000000', 'released');
  await insertHeldReservation('10000000', 'consumed');

  const v = await svc.creditVerdict(orgId);
  expect(v.remainingCredits).toBe(70n); // only the 30 spend counts; released/consumed holds ignored
  expect(v.canProceed).toBe(true);
});

// creditgatese-1-2/1-3: the money-path regression lock. The advisory verdict and
// the atomic reserve() MUST agree at a SUB-credit boundary. Pre-fix the advisory
// summed two SEPARATELY-floored whole-credit values (floor(spent)+floor(held)),
// which under-counts by up to ~1 credit, so it said canProceed:true ~1 credit
// past a limit reserve() (which gates on EXACT micros) enforces. Real Postgres:
// fractional micros are the whole point, so this cannot be a mocked-QB test.
it('creditgatese-1-2/1-3: at a sub-credit boundary the advisory AGREES with reserve() — both block when the exact micro sum hits the limit (floored display shows 1 credit free)', async () => {
  await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n });
  const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
  await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd }));
  // 99.5 spent + 0.5 held = 100_000_000 micro == the 100-credit (100_000_000
  // micro) limit. floor(99_500_000)+floor(500_000) = 99 + 0 = 99 < 100 would
  // (pre-fix) read as "1 credit free" and wrongly proceed.
  await usageRepo.save(usageRow(new Date(), 99_500_000n));
  await insertHeldReservation('500000');

  const v = await svc.creditVerdict(orgId);
  expect(v.canProceed).toBe(false);
  expect(v.blockedBy).toBe('CREDITS');
  // DISPLAY balances stay floored separately and unchanged: 99 spent, 1 nominal
  // remaining — precisely the "looks like headroom" the exact gate closes.
  expect(v.spentCredits).toBe(99n);
  expect(v.remainingCredits).toBe(1n);

  // The invariant: reserve() refuses the smallest possible hold at this exact
  // state (99_500_000 + 500_000 + 1 > 100_000_000), so the advisory must too.
  const r = await reservation.reserve(orgId, '1');
  expect(r.canProceed).toBe(false);
  expect(r.blockedBy).toBe('CREDITS');
});

it('creditgatese-1-2: ONE micro under the boundary, the advisory and reserve() BOTH proceed (negative control — the exact gate is not just "always block")', async () => {
  await policy.upsert(orgId, { billingMode: BillingModeENUM.PREPAID, billingPeriod: CreditBillingPeriodENUM.MONTHLY, allotmentCredits: 100n });
  const { periodKey, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
  await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n, periodKey, expiresAt: periodEnd }));
  // 99.5 spent + 0.499999 held = 99_999_999 micro < 100_000_000 → real headroom.
  await usageRepo.save(usageRow(new Date(), 99_500_000n));
  await insertHeldReservation('499999');

  const v = await svc.creditVerdict(orgId);
  expect(v.canProceed).toBe(true);
  expect(v.blockedBy).toBeNull();

  // reserve() of 1 micro fits exactly (99_999_999 + 1 = 100_000_000, NOT > limit).
  const r = await reservation.reserve(orgId, '1');
  expect(r.canProceed).toBe(true);
});
