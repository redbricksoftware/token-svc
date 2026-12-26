import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

export const RLS_MANAGED_TABLES = [
  'ai_settings',
  'alert_delivery_log',
  'alert_state',
  'api_keys',
  'billing_export_runs',
  'billing_submissions',
  'billing_targets',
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

/**
 * Boot-time safety assertion ensuring the runtime DB connection cannot silently bypass RLS
 * (must be NOSUPERUSER + NOBYPASSRLS) and every managed table has ENABLE + FORCE RLS.
 */
@Injectable()
export class RlsStartupAssertionService implements OnApplicationBootstrap {
  private readonly logger = new Logger(RlsStartupAssertionService.name);

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async onApplicationBootstrap(): Promise<void> {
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
      Array<{ tablename: string; rls_enabled: boolean; rls_forced: boolean }>
    >(
      `SELECT c.relname AS tablename,
              c.relrowsecurity AS rls_enabled,
              c.relforcerowsecurity AS rls_forced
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
    this.logger.log(`RLS startup assertion passed for role '${role.rolname}' across ${RLS_MANAGED_TABLES.length} tables`);
  }
}
