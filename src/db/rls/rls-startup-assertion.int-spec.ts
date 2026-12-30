import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { bindOwnerPolicies } from './owner-policies.js';
import { installRlsOnDataSource } from './rls-query-runner.js';
import { RlsStartupAssertionService } from './rls-startup-assertion.service.js';

jest.setTimeout(180_000);

/** Each of these gave a service that reported healthy and answered 401, or failed at the first billing export. */
describe('the check of the database roles at the start (int)', () => {
  const enforced = process.env.RLS_ENFORCE_ROLE_CHECK;
  let owner: DataSource;
  let runtime: DataSource;
  const start = (ds = runtime) => new RlsStartupAssertionService(ds).onApplicationBootstrap();

  beforeEach(async () => {
    process.env.RLS_ENFORCE_ROLE_CHECK = 'true';
    const infra = await acquireIntInfra();
    owner = await new DataSource({ type: 'postgres', url: infra.databaseUrl }).initialize();
    runtime = installRlsOnDataSource(await new DataSource({ type: 'postgres', url: infra.appDatabaseUrl }).initialize());
  });
  afterEach(async () => {
    if (enforced === undefined) delete process.env.RLS_ENFORCE_ROLE_CHECK;
    else process.env.RLS_ENFORCE_ROLE_CHECK = enforced;
    await runtime?.destroy();
    await owner?.destroy();
  });

  it('passes with the two roles of the documentation, and leaves nothing behind', async () => {
    const rows = () => owner.query(`SELECT (SELECT COUNT(*) FROM organizations) AS orgs, (SELECT COUNT(*) FROM api_keys) AS keys, (SELECT COUNT(*) FROM org_hierarchy_closures) AS closures`);
    const before = await rows();
    await start();
    expect(await rows()).toEqual(before);
  });

  it.each([
    ['api_keys_owner_select', 'api_keys', /API keys cannot be looked up.*auth_lookup_active_api_keys runs as its owner 'token_svc_owner'.*migration:run:prod/],
    ['api_keys_owner_update', 'api_keys', /The use of an API key cannot be recorded.*auth_touch_api_key_use runs as its owner 'token_svc_owner'/],
    ['org_hierarchy_closures_owner_select', 'org_hierarchy_closures', /organizations below another one cannot be looked up/],
  ])('fails without the policy %s, also where the role check is off, until the migration step makes it', async (policy, table, message) => {
    await owner.query(`DROP POLICY "${policy}" ON "${table}"`);
    process.env.RLS_ENFORCE_ROLE_CHECK = 'false';
    await expect(start()).rejects.toThrow(message);
    await bindOwnerPolicies(owner);
    await start();
  });

  it('names a right that the runtime role lacks', async () => {
    await owner.query(`REVOKE EXECUTE ON FUNCTION auth_lookup_active_api_keys(text, text) FROM PUBLIC, token_svc_app`);
    await expect(start()).rejects.toThrow(/lacks a right.*permission denied for function auth_lookup_active_api_keys/);
  });

  it('asks for the migrations when they have not run', async () => {
    await owner.query(`DROP FUNCTION auth_lookup_active_api_keys(text, text)`);
    await expect(start()).rejects.toThrow(/Run the migrations before the start/);
  });

  it('refuses the owner as the runtime role', async () => {
    await expect(start(owner)).rejects.toThrow(/'token_svc_owner' is, or is a member of, 'token_svc_owner', which owns the table/);
  });

  it('starts on a read-only database, where nothing can be tried', async () => {
    const url = new URL((runtime.options as { url: string }).url);
    url.searchParams.set('options', '-c default_transaction_read_only=on');
    const readOnly = await new DataSource({ type: 'postgres', url: url.toString() }).initialize();
    try {
      await start(readOnly);
    } finally {
      await readOnly.destroy();
    }
  });
});
