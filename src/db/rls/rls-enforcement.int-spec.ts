import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { runAsAdmin, runUnauthenticated, runWithOrg, runWithOrgSubtree } from './rls-context.js';
import { installRlsOnDataSource } from './rls-query-runner.js';
import { RLS_MANAGED_TABLES } from './rls-startup-assertion.service.js';

describe('PostgreSQL Row-Level Security enforcement (token_svc_app NOBYPASSRLS)', () => {
  let appDs: DataSource;
  let ownerDs: DataSource;

  const orgParentA = '11111111-1111-4111-8111-111111111111';
  const orgChildA = '22222222-2222-4222-8222-222222222222';
  const orgTenantB = '33333333-3333-4333-8333-333333333333';

  beforeAll(async () => {
    const infra = await acquireIntInfra({ migrate: true });
    ownerDs = new DataSource({ type: 'postgres', url: infra.databaseUrl });
    await ownerDs.initialize();

    appDs = installRlsOnDataSource(
      new DataSource({
        type: 'postgres',
        url: infra.appDatabaseUrl,
        extra: { min: 1, max: 2 },
      }),
    );
    await appDs.initialize();

    // Seed hierarchy + billable events + sensitive rows as owner.
    await ownerDs.query(
      `INSERT INTO organizations (id, name, root_org_id, depth, billing_mode, billing_org_id, credit_pool_mode, credit_pool_org_id)
       VALUES
         ($1, 'Parent A', $1, 0, 'INDEPENDENT', $1, 'ISOLATED', $1),
         ($2, 'Child A', $1, 1, 'ROLL_UP_TO_PARENT', $1, 'SHARED_WITH_PARENT', $1),
         ($3, 'Tenant B', $3, 0, 'INDEPENDENT', $3, 'ISOLATED', $3)`,
      [orgParentA, orgChildA, orgTenantB],
    );
    await ownerDs.query(
      `UPDATE organizations SET parent_org_id = $1 WHERE id = $2`,
      [orgParentA, orgChildA],
    );
    await ownerDs.query(
      `INSERT INTO org_hierarchy_closures (ancestor_org_id, descendant_org_id, depth)
       VALUES ($1, $1, 0), ($2, $2, 0), ($1, $2, 1), ($3, $3, 0)
       ON CONFLICT DO NOTHING`,
      [orgParentA, orgChildA, orgTenantB],
    );
    await ownerDs.query(
      `INSERT INTO usage_events (id, org_id, billing_org_id, occurred_at, name, uncatalogued_llm, uncatalogued_model, input_tokens, output_tokens)
       VALUES
         ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', $1, $1, now(), 'parent-a', 'openai', 'gpt-4o', 10, 5),
         ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', $2, $1, now(), 'child-a', 'openai', 'gpt-4o', 20, 10),
         ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', $3, $3, now(), 'tenant-b', 'openai', 'gpt-4o', 30, 15)`,
      [orgParentA, orgChildA, orgTenantB],
    );
    await ownerDs.query(
      `INSERT INTO billing_targets (id, org_id, name, type, cadence, config)
       VALUES ('cccccccc-cccc-4ccc-8ccc-ccccccccccc1', NULL, 'Global Stripe', 'CSV_TEMPLATE', 'MANUAL', '{"type":"CSV_TEMPLATE","columns":[]}'::jsonb)`,
    );
    await ownerDs.query(
      `INSERT INTO api_keys (id, org_id, name, key_prefix, key_hash, key_digest, scope, key_class, scope_mode, permissions)
       VALUES ('dddddddd-dddd-4ddd-8ddd-ddddddddddd1', $1, 'key-a', 'tok_live_abc1234', 'hash', 'digest-exact-a', 'org', 'org_runtime', 'single_org', ARRAY['usage:read']::text[])`,
      [orgParentA],
    );
  });

  afterAll(async () => {
    await appDs?.destroy();
    await ownerDs?.destroy();
  });

  it('connects as a NOSUPERUSER NOBYPASSRLS role and forces RLS on all managed tables', async () => {
    const [role] = await appDs.query<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    expect(role.rolsuper).toBe(false);
    expect(role.rolbypassrls).toBe(false);

    const rows = await appDs.query<Array<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY($1::text[])`,
      [RLS_MANAGED_TABLES],
    );
    expect(rows.length).toBe(RLS_MANAGED_TABLES.length);
    for (const r of rows) {
      expect(r.relrowsecurity).toBe(true);
      expect(r.relforcerowsecurity).toBe(true);
    }
  });

  it('fails closed on unauthenticated queries and rejects writes with 42501', async () => {
    const rows = await runUnauthenticated(() => appDs.query(`SELECT id FROM usage_events`));
    expect(rows).toEqual([]);
    await expect(
      runUnauthenticated(() =>
        appDs.query(
          `INSERT INTO usage_events (org_id, billing_org_id, occurred_at, name, uncatalogued_llm, uncatalogued_model) VALUES ($1, $1, now(), 'hack', 'openai', 'gpt-4o')`,
          [orgTenantB],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('isolates orgs on unfiltered SQL, allows billing_org_id rollup reads, and scopes org_subtree strictly', async () => {
    const tenantBRows = await runWithOrg(orgTenantB, () => appDs.query<Array<{ name: string }>>(`SELECT name FROM usage_events ORDER BY name`));
    expect(tenantBRows.map((r) => r.name)).toEqual(['tenant-b']);

    // Parent A bills for Child A -> sees parent-a + child-a, never tenant-b!
    const parentARows = await runWithOrg(orgParentA, () => appDs.query<Array<{ name: string }>>(`SELECT name FROM usage_events ORDER BY name`));
    expect(parentARows.map((r) => r.name)).toEqual(['child-a', 'parent-a']);

    // Child A sees ONLY child-a (never parent-a or tenant-b).
    const childARows = await runWithOrg(orgChildA, () => appDs.query<Array<{ name: string }>>(`SELECT name FROM usage_events ORDER BY name`));
    expect(childARows.map((r) => r.name)).toEqual(['child-a']);

    // Parent subtree sees Parent A + Child A org rows, never Tenant B.
    const subtreeOrgs = await runWithOrgSubtree(orgParentA, () => appDs.query<Array<{ name: string }>>(`SELECT name FROM organizations ORDER BY name`));
    expect(subtreeOrgs.map((r) => r.name)).toEqual(['Child A', 'Parent A']);
  });

  it('protects global billing_targets, api_keys, and allows exact SECURITY DEFINER pre-auth lookup', async () => {
    const targets = await runWithOrg(orgParentA, () => appDs.query(`SELECT id FROM billing_targets`));
    expect(targets).toEqual([]);

    const keys = await runWithOrg(orgParentA, () => appDs.query(`SELECT id FROM api_keys`));
    expect(keys).toEqual([]);

    const lookup = await runUnauthenticated(() =>
      appDs.query<Array<{ key_digest: string }>>(`SELECT * FROM auth_lookup_active_api_keys($1, $2)`, ['digest-exact-a', 'tok_live_abc1234']),
    );
    expect(lookup).toHaveLength(1);
    expect(lookup[0].key_digest).toBe('digest-exact-a');

    const adminTargets = await runAsAdmin(() => appDs.query(`SELECT id FROM billing_targets`));
    expect(adminTargets).toHaveLength(1);
  });

  it('does not leak tenant GUCs across concurrent interleaved pooled connections (max: 2)', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        if (i % 3 === 0) return runWithOrg(orgTenantB, () => appDs.query<Array<{ name: string }>>(`SELECT name FROM usage_events`)).then((r) => ({ kind: 'B', names: r.map((x) => x.name) }));
        if (i % 3 === 1) return runWithOrg(orgChildA, () => appDs.query<Array<{ name: string }>>(`SELECT name FROM usage_events`)).then((r) => ({ kind: 'C', names: r.map((x) => x.name) }));
        return runUnauthenticated(() => appDs.query<Array<{ name: string }>>(`SELECT name FROM usage_events`)).then((r) => ({ kind: 'N', names: r.map((x) => x.name) }));
      }),
    );

    for (const r of results) {
      if (r.kind === 'B') expect(r.names).toEqual(['tenant-b']);
      if (r.kind === 'C') expect(r.names).toEqual(['child-a']);
      if (r.kind === 'N') expect(r.names).toEqual([]);
    }
  });

  describe('what the connection of the runtime role can do about the owner', () => {
    const asRuntime = <T>(fn: (q: (sql: string, params?: unknown[]) => Promise<T[]>) => Promise<unknown>) =>
      runUnauthenticated(() => appDs.transaction((em) => fn((sql, params) => em.query(sql, params))));

    it('does not see the keys or the hierarchy without a scope, whatever setting it invents', async () => {
      await asRuntime(async (q) => {
        for (const [name, value] of [['app.scope', 'owner'], ['app.owner', 'true'], ['app.org_id', orgParentA], ['row_security', 'on']]) {
          await q(`SELECT set_config($1, $2, true)`, [name, value]);
        }
        expect(await q(`SELECT id FROM api_keys`)).toEqual([]);
        expect(await q(`SELECT 1 FROM org_hierarchy_closures`)).toEqual([]);
        expect(await q(`UPDATE api_keys SET key_digest = 'mine' RETURNING id`)).toEqual([[], 0]);
      });
    });

    it.each(['SET ROLE token_svc_owner', 'SET SESSION AUTHORIZATION token_svc_owner', 'ALTER TABLE api_keys NO FORCE ROW LEVEL SECURITY', 'ALTER POLICY api_keys_owner_select ON api_keys TO PUBLIC', 'CREATE POLICY mine ON api_keys USING (true)', 'GRANT token_svc_owner TO token_svc_app', 'SET LOCAL row_security = off; SELECT * FROM api_keys'])(
      'is refused: %s',
      async (sql) => {
        await expect(asRuntime((q) => q(sql))).rejects.toMatchObject({ code: '42501' });
      },
    );

    it('cannot put a temporary table in the place of one that the functions of the owner read', async () => {
      await asRuntime(async (q) => {
        await q(`CREATE TEMP TABLE org_hierarchy_closures (ancestor_org_id uuid, descendant_org_id uuid, depth int) ON COMMIT DROP`);
        await q(`INSERT INTO pg_temp.org_hierarchy_closures VALUES ($1, $2, 1)`, [orgParentA, orgTenantB]);
        await q(`GRANT ALL ON pg_temp.org_hierarchy_closures TO PUBLIC`);
        await q(`SELECT set_config('app.scope', 'org_subtree', true), set_config('app.org_id', $1, true)`, [orgParentA]);
        expect(await q(`SELECT name FROM organizations ORDER BY name`)).toEqual([{ name: 'Child A' }, { name: 'Parent A' }]);
      });
    });
  });
});
