import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type QueryRunner } from 'typeorm';
import { explainMissingRight, ROLES_HELP } from './owner-policies.js';
import { runUnauthenticated } from './rls-context.js';

export const RLS_MANAGED_TABLES = [
  'ai_settings',
  'alert_delivery_log',
  'alert_state',
  'api_keys',
  'billing_export_runs',
  'billing_submissions',
  'billing_targets',
  'config_drafts',
  'credit_alert_state',
  'credit_grant_draws',
  'credit_grants',
  'credit_limit_changes',
  'credit_metering_changes',
  'credit_overage',
  'credit_period_closes',
  'credit_pricing',
  'credit_rate_cards',
  'credit_reservations',
  'discounts',
  'feature_definitions',
  'llms',
  'meter_alert_state',
  'meter_events',
  'meter_rate_cards',
  'meters',
  'model_prices',
  'models',
  'org_alert_configs',
  'org_credit_policy',
  'org_discount_applications',
  'org_discounts',
  'org_encryption_keys',
  'org_fee_schedules',
  'org_hierarchy_closures',
  'org_meter_caps',
  'org_plan_assignments',
  'organizations',
  'plans',
  'usage_events',
  'usage_rollups',
  'webhook_deliveries',
] as const;

export function shouldEnforceRlsRoleCheck(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.RLS_ENFORCE_ROLE_CHECK === 'true') return true;
  if (env.RLS_ENFORCE_ROLE_CHECK === 'false') return false;
  return env.NODE_ENV === 'production' || env.NODE_ENV === 'staging';
}

const PG_READ_ONLY = '25006';
const REBIND_HELP = `Run the migrations again with DATABASE_MIGRATION_URL as the owner of the tables (npm run migration:run:prod): that gives the owner the policies it needs, also when nothing is pending. ${ROLES_HELP}`;

/**
 * Boot-time safety assertion ensuring the runtime DB connection cannot silently bypass RLS
 * (must be NOSUPERUSER + NOBYPASSRLS, and no member of the owner of the tables) and every managed
 * table has ENABLE + FORCE RLS.
 *
 * In every environment it also tries what each request needs from the owner of the tables. If that
 * fails, every key gets 401 while the probes report a healthy service, so the start fails instead.
 */
@Injectable()
export class RlsStartupAssertionService implements OnApplicationBootstrap {
  private readonly logger = new Logger(RlsStartupAssertionService.name);

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.assertRoles();
    await this.assertOwnerFunctionsWork();
  }

  private async assertRoles(): Promise<void> {
    if (!shouldEnforceRlsRoleCheck()) {
      this.logger.log('RLS startup role assertion skipped (RLS_ENFORCE_ROLE_CHECK disabled in this env)');
      return;
    }

    const roleRows = await this.ds.query<
      Array<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>
    >(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    const role = roleRows[0];
    if (!role) {
      throw new Error('FATAL: Unable to inspect current PostgreSQL role for RLS enforcement check');
    }
    if (role.rolsuper || role.rolbypassrls) {
      throw new Error(
        `FATAL: Runtime DB role '${role.rolname}' has rolsuper=${role.rolsuper}, rolbypassrls=${role.rolbypassrls}. ` +
          `Connect as a dedicated NOSUPERUSER NOBYPASSRLS role (e.g. token_svc_app) so PostgreSQL RLS is enforced.`,
      );
    }

    const tableRows = await this.ds.query<
      Array<{ tablename: string; rls_enabled: boolean; rls_forced: boolean; owner: string; is_owner: boolean }>
    >(
      `SELECT c.relname AS tablename,
              c.relrowsecurity AS rls_enabled,
              c.relforcerowsecurity AS rls_forced,
              pg_get_userbyid(c.relowner) AS owner,
              pg_has_role(current_user, c.relowner, 'MEMBER') AS is_owner
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema()
         AND c.relkind = 'r'
         AND c.relname = ANY($1::text[])`,
      [RLS_MANAGED_TABLES],
    );
    const byName = new Map(tableRows.map((r) => [r.tablename, r]));
    const violations: string[] = [];
    for (const tbl of RLS_MANAGED_TABLES) {
      const row = byName.get(tbl);
      if (!row || !row.rls_enabled || !row.rls_forced) {
        violations.push(tbl);
      }
    }
    if (violations.length > 0) {
      throw new Error(
        `FATAL: PostgreSQL RLS (ENABLE + FORCE) is missing on tables: ${violations.join(', ')}. ` +
          `Run migration 1700000000013-row-level-security before starting with RLS_ENFORCE_ROLE_CHECK=true.`,
      );
    }
    const owned = tableRows.find((r) => r.is_owner);
    if (owned) {
      throw new Error(
        `FATAL: Runtime DB role '${role.rolname}' is, or is a member of, '${owned.owner}', which owns the table ${owned.tablename}. ` +
          `The owner can switch row level security off. Connect with DATABASE_URL as a role of its own. ${ROLES_HELP}`,
      );
    }
    this.logger.log(`RLS startup assertion passed for role '${role.rolname}' across ${RLS_MANAGED_TABLES.length} tables`);
  }

  /** Tries the SECURITY DEFINER functions on an organization and a key that are never committed. */
  private async assertOwnerFunctionsWork(): Promise<void> {
    await runUnauthenticated(async () => {
      const q = this.ds.createQueryRunner();
      try {
        await q.startTransaction();
        await this.tryOwnerFunctions(q);
      } catch (err) {
        const { code, message } = err as { code?: string; message: string };
        if (code === PG_READ_ONLY) {
          this.logger.warn('The database is read-only, so it was not checked whether API keys can be looked up');
        } else if (code === '42P01' || code === '42883' || code === '42703') {
          throw new Error(`FATAL: The database does not have the schema of this version: ${message}. Run the migrations before the start.`, { cause: err });
        } else {
          throw explainMissingRight(err);
        }
      } finally {
        if (q.isTransactionActive) await q.rollbackTransaction().catch(() => undefined);
        await q.release();
      }
    });
  }

  private async tryOwnerFunctions(q: QueryRunner): Promise<void> {
    const scope = (name: string, orgId = '') => q.query(`SELECT set_config('app.scope', $1, true), set_config('app.org_id', $2, true)`, [name, orgId]);
    const [org, key, digest] = [randomUUID(), randomUUID(), `start-up-check-${randomUUID()}`];

    await scope('admin');
    await q.query(`INSERT INTO organizations (id, name, root_org_id, billing_org_id, credit_pool_org_id) VALUES ($1, 'start-up check', $1, $1, $1)`, [org]);
    await q.query(`INSERT INTO org_hierarchy_closures (ancestor_org_id, descendant_org_id, depth) VALUES ($1, $1, 0)`, [org]);
    await q.query(`INSERT INTO api_keys (id, org_id, name, key_prefix, key_hash, key_digest, scope) VALUES ($1, $2, 'start-up check', 'start-up', '-', $3, 'org')`, [key, org, digest]);

    await scope('');
    const found = (await q.query(`SELECT id FROM auth_lookup_active_api_keys($1::text, ''::text)`, [digest])) as unknown[];
    if (found.length === 0) {
      throw new Error(`FATAL: API keys cannot be looked up, so every request would get 401. ${await this.ownerOf(q, 'auth_lookup_active_api_keys(text, text)')} ${REBIND_HELP}`);
    }
    await q.query(`SELECT auth_touch_api_key_use($1::uuid, $2::text)`, [key, digest]);
    await scope('admin');
    const [touched] = (await q.query(`SELECT last_used_at FROM api_keys WHERE id = $1`, [key])) as Array<{ last_used_at: Date | null }>;
    if (!touched?.last_used_at) {
      throw new Error(`FATAL: The use of an API key cannot be recorded. ${await this.ownerOf(q, 'auth_touch_api_key_use(uuid, text)')} ${REBIND_HELP}`);
    }

    await scope('org_subtree', org);
    let matches: unknown;
    try {
      [{ matches }] = (await q.query(`SELECT app_rls_org_matches($1::uuid) AS matches`, [org])) as Array<{ matches: unknown }>;
    } catch (err) {
      // The policy of the closure table asks this function, which asks the closure table, and so on.
      if ((err as { code?: string }).code !== '54001') throw err;
    }
    if (matches !== true) {
      throw new Error(`FATAL: The organizations below another one cannot be looked up, so billing exports and keys for a subtree would fail. The function app_rls_org_matches runs as the owner of the tables, and row level security hides the hierarchy from that role. ${REBIND_HELP}`);
    }
  }

  private async ownerOf(q: QueryRunner, fn: string): Promise<string> {
    const [row] = (await q.query(`SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE oid = to_regprocedure($1)`, [fn])) as Array<{ owner: string }>;
    return `The function ${fn.split('(')[0]} runs as its owner '${row?.owner}', and row level security hides the keys from that role.`;
  }
}
