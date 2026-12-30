import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../test/helpers/intInfra.js';
import { seedOrganization } from '../../test/helpers/seedOrganization.js';

jest.setTimeout(180_000);

describe('checks and indexes of the database (int)', () => {
  let ds: DataSource;
  let app: DataSource;
  let orgId: string;

  beforeAll(async () => {
    const { databaseUrl, appDatabaseUrl } = await acquireIntInfra();
    app = new DataSource({ type: 'postgres', url: appDatabaseUrl });
    await app.initialize();
    ds = new DataSource({ type: 'postgres', url: databaseUrl });
    await ds.initialize();
    ({ id: orgId } = await seedOrganization(ds));
    await ds.query(`INSERT INTO org_credit_policy (org_id) VALUES ($1)`, [orgId]);
  });
  afterAll(async () => {
    await app?.destroy();
    await ds?.destroy();
  });

  const key = (scope: string, org: string | null) => ds.query(`INSERT INTO api_keys (org_id, name, key_prefix, key_hash, scope) VALUES ($1, gen_random_uuid()::text, 'p', 'h', $2::api_key_scope)`, [org, scope]);

  it.each([
    ['credit_pricing_positive', () => ds.query(`INSERT INTO credit_pricing (credit_value_micro_cents, effective_from) VALUES (0, now())`)],
    ['org_credit_policy_rollover_pct', () => ds.query(`UPDATE org_credit_policy SET rollover_percent = 101`)],
    ['org_credit_policy_allotment_nonneg', () => ds.query(`UPDATE org_credit_policy SET allotment_credits = -1`)],
    ['org_credit_policy_overage_nonneg', () => ds.query(`UPDATE org_credit_policy SET overage_cap_credits = -1`)],
    ['org_credit_policy_metering_ck', () => ds.query(`UPDATE org_credit_policy SET metering = 'SOMETIMES'`)],
    ['api_keys_org_scope_consistent', () => key('org', null)],
    ['api_keys_org_scope_consistent', () => key('admin', orgId)],
    ['credit_limit_changes_ck', () => ds.query(`INSERT INTO credit_limit_changes (org_id) VALUES ($1)`, [orgId])],
    ['model_prices_nonneg', () => ds.query(`UPDATE model_prices SET char_micro_cents = -1`)],
  ])('%s refuses a value that makes no sense', async (constraint, write) => {
    await expect(write()).rejects.toMatchObject({ code: '23514', constraint });
  });

  it('takes the values at the edge', async () => {
    await ds.query(`UPDATE org_credit_policy SET rollover_percent = 100, allotment_credits = 0, overage_cap_credits = 0, metering = 'METERED'`);
    await key('org', orgId);
    await key('admin', null);
  });

  /** As the role of the running service: the policies of row level security read columns as well. */
  const plan = async (sql: string, params: unknown[] = []): Promise<string> =>
    app.transaction(async (em) => {
      await em.query(`SELECT set_config('app.scope', 'admin', true)`);
      await em.query(`SET LOCAL enable_seqscan = off`);
      await em.query(`SET LOCAL enable_bitmapscan = off`);
      return JSON.stringify(await em.query(`EXPLAIN (FORMAT JSON) ${sql}`, params));
    });

  it('sums the usage of a period from the index alone', async () => {
    const p = await plan(`SELECT SUM(credits_charged_micro), MAX(admitted_at) FROM usage_events WHERE org_id = $1 AND occurred_at >= now() - interval '30 days' AND occurred_at < now()`, [orgId]);
    expect(p).toContain('Index Only Scan');
    expect(p).toContain('usage_events_org_time_credits_idx');
  });

  it.each(['credit_alert_state', 'meter_alert_state'])('finds the undelivered rows of %s by an index', async (table) => {
    expect(await plan(`SELECT 1 FROM ${table} WHERE delivered_at IS NULL AND fired_at >= now() - interval '35 days' ORDER BY swept_at NULLS FIRST, fired_at LIMIT 500`)).toContain(`${table}_undelivered_idx`);
  });
});
