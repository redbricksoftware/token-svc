import { randomUUID } from 'node:crypto';
import { DataSource, type Repository } from 'typeorm';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';
import { CreditPolicyService } from './credit-policy.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

/**
 * FLUX-UX-1 C1 — real-Postgres coverage for migration 1781110000000's four
 * velocity-cap columns on `org_credit_policy`.
 *
 * What only a real DB can prove, and the unit specs therefore cannot:
 *  - the migration applies on a fresh database in ascending order with the
 *    rest of MIGRATIONS (the entity would otherwise typecheck against columns
 *    that do not exist);
 *  - the bigint <-> bigintTransformer round-trip survives a value past
 *    Number.MAX_SAFE_INTEGER, which is the whole reason these are bigint;
 *  - NULL really is the stored default for every pre-existing row, which is
 *    what makes the feature a no-op until an org opts in;
 *  - the non-negative CHECK constraint actually rejects a negative cap;
 *  - down() drops cleanly, so the slot can be rolled back.
 *
 * WRITTEN-UNEXECUTED: Docker/Postgres were unavailable in the session that
 * wrote this. It is on the USER-OWED fresh-DB rehearsal queue in SESSIONS.md
 * alongside token-svc 1781035000000 and svc 1780470000000.
 */
jest.setTimeout(180_000);

let infra: { databaseUrl: string; redisUrl: string };
let ds: DataSource;
let svc: CreditPolicyService;
let orgRepo: Repository<Organization>;
let policyRepo: Repository<OrgCreditPolicy>;
let orgId: string;

beforeAll(async () => {
  infra = await acquireIntInfra();
  ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
  await ds.initialize();
  await ds.runMigrations();

  orgRepo = ds.getRepository(Organization);
  policyRepo = ds.getRepository(OrgCreditPolicy);
  svc = new CreditPolicyService(policyRepo);
}, 120_000);

afterAll(async () => {
  await ds?.destroy();
});

beforeEach(async () => {
  const org = await orgRepo.save(orgRepo.create({ name: `velocity-caps-test-${randomUUID()}` }));
  orgId = org.id;
});

it('migration 1781110000000 adds all four columns as NULLABLE bigint with no default', async () => {
  const rows: Array<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }> = await ds.query(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_name = 'org_credit_policy'
        AND column_name IN ('daily_cutoff_credits','weekly_cutoff_credits','daily_warning_credits','weekly_warning_credits')
      ORDER BY column_name`,
  );
  expect(rows).toHaveLength(4);
  for (const row of rows) {
    expect(row.data_type).toBe('bigint');
    expect(row.is_nullable).toBe('YES');
    // No default: an existing row must come back NULL, i.e. uncapped.
    expect(row.column_default).toBeNull();
  }
});

it('a policy row written without velocity caps reads back all-null — the no-op default for every pre-existing org', async () => {
  await svc.upsert(orgId, { allotmentCredits: 100n });
  const p = await svc.getForOrg(orgId);
  expect(p.dailyCutoffCredits).toBeNull();
  expect(p.weeklyCutoffCredits).toBeNull();
  expect(p.dailyWarningCredits).toBeNull();
  expect(p.weeklyWarningCredits).toBeNull();
});

it('round-trips all four caps as bigint, including a value past Number.MAX_SAFE_INTEGER', async () => {
  const huge = 9_007_199_254_740_993n; // MAX_SAFE_INTEGER + 2 — loses precision as a JS number
  await svc.upsert(orgId, { dailyCutoffCredits: 250n, weeklyCutoffCredits: 1000n, dailyWarningCredits: 200n, weeklyWarningCredits: huge });

  const p = await svc.getForOrg(orgId);
  expect(p.dailyCutoffCredits).toBe(250n);
  expect(p.weeklyCutoffCredits).toBe(1000n);
  expect(p.dailyWarningCredits).toBe(200n);
  expect(p.weeklyWarningCredits).toBe(huge);
});

it('stores a ZERO cutoff distinctly from NULL — 0 means "spend nothing", NULL means "uncapped"', async () => {
  await svc.upsert(orgId, { dailyCutoffCredits: 0n });
  const p = await svc.getForOrg(orgId);
  expect(p.dailyCutoffCredits).toBe(0n);
  expect(p.dailyCutoffCredits).not.toBeNull();
});

it('a partial merge that omits the velocity caps leaves them intact', async () => {
  await svc.upsert(orgId, { dailyCutoffCredits: 250n, weeklyCutoffCredits: 1000n });
  await svc.upsert(orgId, { rolloverPercent: 25 });

  const p = await svc.getForOrg(orgId);
  expect(p.rolloverPercent).toBe(25);
  expect(p.dailyCutoffCredits).toBe(250n);
  expect(p.weeklyCutoffCredits).toBe(1000n);
});

it('explicit null clears a previously-set cap', async () => {
  await svc.upsert(orgId, { dailyCutoffCredits: 250n });
  await svc.upsert(orgId, { dailyCutoffCredits: null });
  expect((await svc.getForOrg(orgId)).dailyCutoffCredits).toBeNull();
});

it('the CHECK constraint rejects a negative cap', async () => {
  await svc.upsert(orgId, { allotmentCredits: 100n });
  await expect(ds.query(`UPDATE org_credit_policy SET daily_cutoff_credits = -1 WHERE org_id = $1`, [orgId])).rejects.toThrow(/org_credit_policy_velocity_caps_non_negative/);
});

it('down() drops the constraint and all four columns', async () => {
  // Look the class up by constructor name, then instantiate — MigrationInterface
  // itself declares no `name`, only the concrete classes do.
  const MigrationClass = MIGRATIONS.find((m) => m.name === 'CreditPolicyVelocityCaps1781110000000');
  expect(MigrationClass).toBeDefined();
  const migration = new MigrationClass!();

  const runner = ds.createQueryRunner();
  try {
    await migration.down(runner);
    const after = (await runner.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'org_credit_policy'
          AND column_name IN ('daily_cutoff_credits','weekly_cutoff_credits','daily_warning_credits','weekly_warning_credits')`,
    )) as Array<{ column_name: string }>;
    expect(after).toHaveLength(0);
    // Re-apply so the shared DB is left as the rest of the suite expects.
    await migration.up(runner);
  } finally {
    await runner.release();
  }
});
