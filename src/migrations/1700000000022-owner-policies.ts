import { MigrationInterface, QueryRunner } from 'typeorm';
import { bindOwnerPolicies, dropOwnerPolicies } from '../db/rls/owner-policies.js';

const DEFINER_FUNCTIONS = ['app_rls_org_matches(uuid)', 'auth_lookup_active_api_keys(text, text)', 'auth_touch_api_key_use(uuid, text)'];

/**
 * The owner of the tables needs no superuser rights and no BYPASSRLS any more. Without them, as on
 * most managed Postgres services, no API key was found, and a request for an organization with
 * those below it ended in "stack depth limit exceeded".
 *
 * Row level security stays forced on every table.
 */
export class OwnerPolicies1700000000022 implements MigrationInterface {
  name = 'OwnerPolicies1700000000022';

  public async up(q: QueryRunner): Promise<void> {
    await bindOwnerPolicies(q);
    // Unless pg_temp is named, it is searched first: a temporary table of the caller with the name
    // of a real one would be read in its place, with the rights of the owner.
    for (const fn of DEFINER_FUNCTIONS) await q.query(`ALTER FUNCTION ${fn} SET search_path = pg_catalog, public, pg_temp`);
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const fn of DEFINER_FUNCTIONS) await q.query(`ALTER FUNCTION ${fn} SET search_path = pg_catalog, public`);
    await dropOwnerPolicies(q);
  }
}
