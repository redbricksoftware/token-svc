import type { DataSource, QueryRunner } from 'typeorm';

/**
 * What the SECURITY DEFINER functions of migration 1700000000013 do to the tables, as the role that
 * owns them. Every table has FORCE ROW LEVEL SECURITY, so that role is bound by the policies too,
 * unless it is a superuser or has BYPASSRLS.
 */
const OWNER_POLICIES = [
  // auth_lookup_active_api_keys: the caller has no scope yet, it is about to get one.
  { name: 'api_keys_owner_select', table: 'api_keys', command: 'SELECT', check: 'USING (true)', fn: 'auth_lookup_active_api_keys(text, text)' },
  // auth_touch_api_key_use
  { name: 'api_keys_owner_update', table: 'api_keys', command: 'UPDATE', check: 'USING (true) WITH CHECK (true)', fn: 'auth_touch_api_key_use(uuid, text)' },
  // app_rls_org_matches: the policy of the closure table calls it, and it reads the closure table.
  { name: 'org_hierarchy_closures_owner_select', table: 'org_hierarchy_closures', command: 'SELECT', check: 'USING (true)', fn: 'app_rls_org_matches(uuid)' },
] as const;

/**
 * Lets the owner of those functions, and nobody else, do what they do.
 *
 * The door is the role itself (`TO <owner>`), not a setting: the runtime role can set any `app.*`
 * value, but it cannot become the owner. A policy keeps the role it was made for, so after a change
 * of the owner, or a restore as another role, this makes the policies anew. When they are right it
 * changes nothing and takes no lock.
 */
export async function bindOwnerPolicies(db: Pick<DataSource | QueryRunner, 'query'>): Promise<void> {
  for (const p of OWNER_POLICIES) {
    const [state] = (await db.query(
      `SELECT pg_get_userbyid(f.proowner) AS owner,
              EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = to_regclass($2) AND p.polname = $3 AND p.polroles = ARRAY[f.proowner]) AS bound
         FROM pg_proc f WHERE f.oid = to_regprocedure($1)`,
      [p.fn, p.table, p.name],
    )) as Array<{ owner: string; bound: boolean }>;
    if (!state || state.bound) continue;
    const owner = `"${state.owner.replaceAll('"', '""')}"`;
    await db.query(`DROP POLICY IF EXISTS "${p.name}" ON "${p.table}"; CREATE POLICY "${p.name}" ON "${p.table}" FOR ${p.command} TO ${owner} ${p.check}`);
  }
}

export async function dropOwnerPolicies(q: QueryRunner): Promise<void> {
  for (const p of OWNER_POLICIES) await q.query(`DROP POLICY IF EXISTS "${p.name}" ON "${p.table}"`);
}

export const ROLES_HELP = 'See the section Database roles in STANDALONE.md.';

/** Says of a missing right that it is about the roles of the database; any other error stays as it is. */
export function explainMissingRight(err: unknown): unknown {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: string };
  if (code !== '42501') return err;
  return new Error(`FATAL: The runtime DB role lacks a right that the service needs: ${message}. Grant it as the owner of the tables. ${ROLES_HELP}`, { cause: err });
}
