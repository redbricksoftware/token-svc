import { randomUUID } from 'node:crypto';
import { DataSource, type Repository } from 'typeorm';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-sdk/types';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { CreditGrant } from '../entities/credit-grant.entity.js';
import { CreditGrantService } from './credit-grant.service.js';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import { resolveBillingPeriod } from '../../shared/credit-period.helpers.js';
import { CreditLedgerService } from './credit-ledger.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

let infra: { databaseUrl: string; redisUrl: string };
let ds: DataSource;
let svc: CreditGrantService;
let grantRepo: Repository<CreditGrant>;
let orgRepo: Repository<Organization>;
let orgId: string;

beforeAll(async () => {
  infra = await acquireIntInfra();
  ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
  await ds.initialize();
  await ds.runMigrations();

  grantRepo = ds.getRepository(CreditGrant);
  orgRepo = ds.getRepository(Organization);
  svc = new CreditGrantService(grantRepo);
}, 120_000);

afterAll(async () => {
  await ds?.destroy();
});

beforeEach(async () => {
  // credit_grants.org_id FKs organizations(id) — seed a fresh org per test so
  // rows/counts are isolated (avoids cross-test idempotency-key collisions).
  const org = await orgRepo.save(orgRepo.create({ name: `credit-grant-test-${randomUUID()}` }));
  orgId = org.id;
});

it('persists a grant with bigint amountCredits round-tripped', async () => {
  const grant = await svc.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n });

  expect(grant.id).toEqual(expect.any(String));
  expect(grant.orgId).toBe(orgId);
  expect(grant.source).toBe(CreditGrantSourceENUM.PLAN_ALLOTMENT);
  expect(typeof grant.amountCredits).toBe('bigint');
  expect(grant.amountCredits).toBe(100n);
  expect(grant.idempotencyKey).toBeNull();
  expect(grant.expiresAt).toBeNull();
  expect(grant.periodKey).toBeNull();
  expect(grant.metadata).toEqual({});

  // Round-trip from a fresh read confirms the bigint transformer on read too.
  const found = await grantRepo.findOneByOrFail({ id: grant.id });
  expect(typeof found.amountCredits).toBe('bigint');
  expect(found.amountCredits).toBe(100n);
});

it('is idempotent on (orgId, idempotencyKey): a second grant() call returns the existing row, not a duplicate', async () => {
  const idempotencyKey = `grant-${randomUUID()}`;

  const first = await svc.grant({ orgId, source: CreditGrantSourceENUM.TOP_UP, amountCredits: 50n, idempotencyKey });
  const second = await svc.grant({ orgId, source: CreditGrantSourceENUM.TOP_UP, amountCredits: 50n, idempotencyKey });

  expect(second.id).toBe(first.id);
  expect(typeof second.amountCredits).toBe('bigint');
  expect(second.amountCredits).toBe(50n);

  const count = await grantRepo.count({ where: { orgId } });
  expect(count).toBe(1);
});

it('billingrecon-1-2: grantDetailed reports inserted=true on the real INSERT and inserted=false on the real ON CONFLICT DO NOTHING re-run', async () => {
  const idempotencyKey = `grant-${randomUUID()}`;

  // First call actually inserts the row → inserted:true.
  const first = await svc.grantDetailed({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 10_000n, idempotencyKey });
  expect(first.inserted).toBe(true);
  expect(first.grant.idempotencyKey).toBe(idempotencyKey);

  // Second call with the SAME key models a concurrent writer (webhook / D's
  // cron) having already landed it: the partial-unique index makes this hit ON
  // CONFLICT DO NOTHING, so NO row is inserted and the pre-existing one is
  // returned → inserted:false. A mocked repo cannot prove this because it never
  // exercises the real conflict; only a real Postgres does.
  const second = await svc.grantDetailed({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 10_000n, idempotencyKey });
  expect(second.inserted).toBe(false);
  expect(second.grant.id).toBe(first.grant.id); // same row, not a duplicate

  // And exactly one row exists — the no-op wrote nothing.
  expect(await grantRepo.count({ where: { orgId } })).toBe(1);
});

it('allows multiple null-idempotencyKey grants for the same org without colliding', async () => {
  const a = await svc.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 5n });
  const b = await svc.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 5n });

  expect(a.id).not.toBe(b.id);

  const count = await grantRepo.count({ where: { orgId } });
  expect(count).toBe(2);
});

it('sets expiresAt, periodKey, and metadata when provided', async () => {
  const expiresAt = new Date('2099-01-01T00:00:00Z');
  const grant = await svc.grant({
    orgId,
    source: CreditGrantSourceENUM.ADJUSTMENT,
    amountCredits: 7n,
    expiresAt,
    periodKey: '2026-07',
    metadata: { note: 'manual seed' },
  });

  expect(grant.expiresAt?.toISOString()).toBe(expiresAt.toISOString());
  expect(grant.periodKey).toBe('2026-07');
  expect(grant.metadata).toEqual({ note: 'manual seed' });
});

it('is visible to the ledger balance after granting', async () => {
  const ledger = new CreditLedgerService(ds);

  await svc.grant({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 42n });

  expect(await ledger.periodBalance(orgId, new Date())).toMatchObject({ grantedCredits: 42n, spentMicro: 0n });
});

/**
 * TOK-QUAL-005 (bryced ruling 2026-08-02): negative ADJUSTMENT grants are
 * allowed so credits granted in error can be clawed back without deleting the
 * original row, but never below a zero balance.
 *
 * Real-Postgres half of the coverage: the SIGN rule lives in the
 * `credit_grant_amount_sign` CHECK (migration 1781035000000) and only a real
 * DB can prove it — the service-level source/balance guards are unit-tested in
 * credit-grant.service.spec.ts.
 */
describe('negative ADJUSTMENT clawback (TOK-QUAL-005)', () => {
  it('DB CHECK accepts a negative ADJUSTMENT written directly, bypassing the service', async () => {
    await expect(ds.query(`INSERT INTO credit_grants (org_id, source, amount_credits) VALUES ($1, 'ADJUSTMENT', -25) RETURNING id`, [orgId])).resolves.toHaveLength(1);
  });

  it('DB CHECK rejects a negative amount on every other source, even written directly', async () => {
    for (const source of ['PLAN_ALLOTMENT', 'TOP_UP', 'PROMO', 'ROLLOVER']) {
      // The service refuses these before the DB sees them; this asserts the
      // hard backstop underneath, for any writer that skips the service.
      await expect(ds.query(`INSERT INTO credit_grants (org_id, source, amount_credits) VALUES ($1, $2, -25)`, [orgId, source])).rejects.toThrow(/credit_grant_amount_sign/);
    }
  });

  it('clawback within the balance succeeds and lowers the balance, leaving the original grant intact', async () => {
    const ledger = new CreditLedgerService(ds);
    const original = await svc.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 100n });

    const clawback = await svc.grant({ orgId, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -40n, metadata: { reason: 'granted in error' } });

    expect(clawback.amountCredits).toBe(-40n);
    expect((await ledger.periodBalance(orgId, new Date())).grantedCredits).toBe(60n);
    // The audit trail is the point: the erroneous grant is still on the ledger.
    await expect(grantRepo.findOneByOrFail({ id: original.id })).resolves.toMatchObject({ amountCredits: 100n });
  });

  it('rejects a clawback larger than the balance and writes NO row', async () => {
    await svc.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 100n });

    await expect(svc.grant({ orgId, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -101n })).rejects.toThrow(/below a zero balance \(available: 100\)/);

    expect(await grantRepo.count({ where: { orgId } })).toBe(1);
  });

  it('a clawback to EXACTLY zero is allowed — the floor is inclusive', async () => {
    await svc.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 100n });

    await expect(svc.grant({ orgId, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -100n })).resolves.toMatchObject({ amountCredits: -100n });
  });

  it('counts spend against the balance, not just grants', async () => {
    // 100 granted, 60 already spent -> only 40 is clawable.
    await svc.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 100n });
    await ds.query(
      `INSERT INTO usage_events (org_id, occurred_at, name, model_id, model_price_id, input_tokens, output_tokens, cost_cents, credits_charged_micro, billable)
       SELECT $1, now(), 'spend', m.id, p.id, 1, 0, 60, 60000000, true
         FROM models m JOIN model_prices p ON p.model_id = m.id AND p.effective_to IS NULL
        WHERE m.slug = 'claude-sonnet-5-6' LIMIT 1`,
      [orgId],
    );

    await expect(svc.grant({ orgId, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -41n })).rejects.toThrow(/available: 40/);
    await expect(svc.grant({ orgId, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -40n })).resolves.toMatchObject({ amountCredits: -40n });
  });

  it('an expired grant does not fund a clawback', async () => {
    await svc.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 100n, expiresAt: new Date('2000-01-01T00:00:00Z') });

    await expect(svc.grant({ orgId, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -1n })).rejects.toThrow(/available: 0/);
  });

  it('an idempotent clawback retried returns the same row and does not double-debit', async () => {
    const idempotencyKey = `clawback-${randomUUID()}`;
    await svc.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 100n });

    const first = await svc.grant({ orgId, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -60n, idempotencyKey });
    const second = await svc.grant({ orgId, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -60n, idempotencyKey });

    expect(second.id).toBe(first.id);
    // Were the retry treated as a fresh clawback it would have been REJECTED
    // (only 40 left), so this also pins that the retry path is not the guard's.
    const ledger = new CreditLedgerService(ds);
    expect((await ledger.periodBalance(orgId, new Date())).grantedCredits).toBe(40n);
  });

  it('concurrent clawbacks cannot jointly overdraw', async () => {
    await svc.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 100n });
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => svc.grant({ orgId, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -30n })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect((await new CreditLedgerService(ds).periodBalance(orgId, new Date())).grantedCredits).toBe(10n);
  });

  it('credits held by a run in flight cannot be clawed back', async () => {
    await svc.grant({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 100n });
    const { periodStart, periodEnd } = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date());
    await ds.query(`INSERT INTO credit_reservations (org_id, amount_credits_micro, status, period_start, period_end, expires_at) VALUES ($1, 70000000, 'held', $2, $3, $3)`, [orgId, periodStart, periodEnd]);
    await expect(svc.grant({ orgId, source: CreditGrantSourceENUM.ADJUSTMENT, amountCredits: -31n })).rejects.toThrow(/available: 30/);
  });

  it('service rejects a negative non-ADJUSTMENT source before the DB is asked', async () => {
    await expect(svc.grant({ orgId, source: CreditGrantSourceENUM.TOP_UP, amountCredits: -5n })).rejects.toThrow(/only valid for source=ADJUSTMENT/);
    expect(await grantRepo.count({ where: { orgId } })).toBe(0);
  });
});
