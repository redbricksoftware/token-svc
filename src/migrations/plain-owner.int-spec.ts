import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../test/helpers/intInfra.js';
import { OWNER, RUNTIME } from '../../test/helpers/plainRoles.js';
import { seedOrganization } from '../../test/helpers/seedOrganization.js';
import { runMigrations } from '../db/runMigrations.js';
import { MIGRATIONS } from './index.js';

jest.setTimeout(180_000);

const POLICIES = ['api_keys_owner_select', 'api_keys_owner_update', 'org_hierarchy_closures_owner_select'];

/**
 * A managed Postgres has no superuser to give away: there the migrations run as an ordinary role that
 * owns the tables. Since migration 13 all it does with rows must satisfy the policies of row level
 * security. The sessions here have no scope, like those of `npm run migration:run`.
 */
describe('migrations as an owner that is not a superuser (int)', () => {
  let superuser: DataSource;
  let owner: DataSource;
  let runtime: DataSource;
  const connect = (url: string, migrations?: typeof MIGRATIONS) => new DataSource({ type: 'postgres', url, migrations, migrationsTransactionMode: 'each' }).initialize();
  const upTo = (name: string) => MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.name === name) + 1);
  const before22 = upTo('UndeliveredAlertsIndex1700000000021');

  beforeEach(async () => {
    const infra = await acquireIntInfra({ migrate: false });
    superuser = await connect(infra.superuserUrl);
    owner = await connect(infra.databaseUrl, MIGRATIONS);
    runtime = await connect(infra.appDatabaseUrl);
  });
  afterEach(async () => {
    for (const ds of [runtime, owner, superuser]) if (ds?.isInitialized) await ds.destroy();
  });

  /** One organization with a key and some usage, whoever owns the tables. */
  const seed = (ds: DataSource): Promise<string> =>
    ds.transaction(async (em) => {
      await em.query(`SELECT set_config('app.scope', 'admin', true)`);
      const { id } = await seedOrganization(em as unknown as DataSource);
      await em.query(`INSERT INTO api_keys (org_id, name, key_prefix, key_hash, key_digest, scope) VALUES ($1, 'k', 'tok_live', 'h', 'digest', 'org')`, [id]);
      const [{ grant }] = await em.query<Array<{ grant: string }>>(`INSERT INTO credit_grants (org_id, source, amount_credits) VALUES ($1, 'PROMO', 5) RETURNING id AS grant`, [id]);
      return `${id} ${grant}`;
    });
  const lookup = async () => (await runtime.query<unknown[]>(`SELECT id FROM auth_lookup_active_api_keys('digest', '')`)).length;
  const subtree = (orgId: string) =>
    runtime.transaction(async (em) => {
      await em.query(`SELECT set_config('app.scope', 'org_subtree', true), set_config('app.org_id', $1, true)`, [orgId]);
      return (await em.query<unknown[]>(`SELECT id FROM organizations`)).length;
    });
  const works = async (orgId: string) => {
    expect(await lookup()).toBe(1);
    expect(await subtree(orgId)).toBe(1);
  };

  it('has no rights beyond those the documentation names', async () => {
    const roles = await superuser.query(`SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = ANY($1) ORDER BY 1`, [[OWNER.name, RUNTIME.name]]);
    const none = { rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false };
    expect(roles).toEqual([
      { rolname: RUNTIME.name, ...none },
      { rolname: OWNER.name, ...none },
    ]);
    expect(await superuser.query(`SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid IN (m.member, m.roleid) WHERE r.rolname = ANY($1)`, [[OWNER.name, RUNTIME.name]])).toEqual([]);
  });

  const flash = () =>
    owner.query<Array<{ input: number }>>(
      `SELECT p.input_micro_cents_per_token::int AS input FROM model_prices p JOIN models m ON m.id = p.model_id WHERE m.slug = 'gemini-3.8-flash' ORDER BY p.effective_from`,
    );
  const speech = async () => (await owner.query<Array<{ n: number }>>(`SELECT COUNT(*)::int AS n FROM models WHERE slug IN ('nova-3', 'whisper-1')`))[0].n;

  it('run, can all be taken back one by one, and run again', async () => {
    const speechAt = MIGRATIONS.findIndex((m) => m.name === 'SpeechAndEmbeddingPrices1700000000016');
    for (let round = 0; round < 2; round++) {
      expect(await runMigrations(owner)).toBe(MIGRATIONS.length);
      expect(await flash()).toEqual([{ input: 75 }, { input: 150 }]);
      expect(await speech()).toBe(2);
      if (round === 1) break;
      for (let i = MIGRATIONS.length; i > 0; i--) {
        if (i === speechAt) {
          expect(await flash()).toEqual([{ input: 75 }]);
          expect(await speech()).toBe(0);
        }
        await owner.undoLastMigration({ transaction: 'each' });
      }
      expect(await owner.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'migrations'`)).toEqual([]);
    }
    const [orgId] = (await seed(owner)).split(' ');
    await works(orgId);
  });

  it('take row level security off and put it back with the rows there', async () => {
    await runMigrations(owner);
    const [orgId, grant] = (await seed(owner)).split(' ');
    const rlsAt = MIGRATIONS.findIndex((m) => m.name === 'RowLevelSecurity1700000000013');
    for (let i = MIGRATIONS.length; i > rlsAt; i--) await owner.undoLastMigration({ transaction: 'each' });
    expect(await owner.query(`SELECT id FROM credit_grants`)).toEqual([{ id: grant }]);
    await runMigrations(owner);
    await works(orgId);
  });

  it('repair an installation that was made by such an owner', async () => {
    const old = await connect(owner.options.type === 'postgres' ? owner.options.url! : '', before22);
    await old.runMigrations({ transaction: 'each' });
    const [orgId] = (await seed(old)).split(' ');
    await old.destroy();
    expect(await lookup()).toBe(0);
    await expect(subtree(orgId)).rejects.toMatchObject({ code: '54001' });

    expect(await runMigrations(owner)).toBe(MIGRATIONS.length - before22.length);
    await works(orgId);
  });

  it('upgrade an installation that a superuser made, also when a plain owner takes it over', async () => {
    const old = await connect((superuser.options as { url: string }).url, before22);
    await old.runMigrations({ transaction: 'each' });
    const [orgId] = (await seed(old)).split(' ');
    await old.destroy();
    await works(orgId);
    const upgrade = await connect((superuser.options as { url: string }).url, MIGRATIONS);
    await runMigrations(upgrade);
    await upgrade.destroy();
    await works(orgId);

    const mine = `FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace`;
    await superuser.query(`DO $$ DECLARE r record; BEGIN
      FOR r IN SELECT c.oid::regclass AS name ${mine} AND c.relkind = 'r' LOOP EXECUTE format('ALTER TABLE %s OWNER TO ${OWNER.name}', r.name); END LOOP;
      FOR r IN SELECT p.oid::regprocedure AS name FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.pronamespace = 'public'::regnamespace AND l.lanname <> 'c' LOOP EXECUTE format('ALTER FUNCTION %s OWNER TO ${OWNER.name}', r.name); END LOOP;
    END $$`);
    expect(await lookup()).toBe(0);

    expect(await runMigrations(owner)).toBe(0); // nothing pending, and still the policies are made anew
    await works(orgId);
  });

  it('give the policies to the owner alone, and leave everything else forced', async () => {
    await runMigrations(owner);
    const all = await owner.query<Array<{ polname: string; roles: string[]; relforcerowsecurity: boolean }>>(
      `SELECT p.polname, ARRAY(SELECT CASE r WHEN 0 THEN 'public' ELSE pg_get_userbyid(r) END FROM unnest(p.polroles) r)::text[] AS roles, c.relforcerowsecurity
         FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid ORDER BY 1`,
    );
    expect(all.filter((p) => !p.roles.includes('public'))).toEqual(POLICIES.map((polname) => ({ polname, roles: [OWNER.name], relforcerowsecurity: true })));
    expect(all.filter((p) => !p.relforcerowsecurity)).toEqual([]);
    const ids = () => owner.query(`SELECT oid FROM pg_policy ORDER BY 1`);
    const before = await ids();
    await runMigrations(owner);
    expect(await ids()).toEqual(before); // a run with nothing to do does not touch them
  });
});
