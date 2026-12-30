import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

interface Db {
  query(sql: string): Promise<unknown>;
}

export const OWNER = { name: 'token_svc_owner', password: 'token_svc_owner_test' } as const;
export const RUNTIME = { name: 'token_svc_app', password: 'token_svc_app_test' } as const;

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docker', 'roles', 'create-roles.sql');
/** What STANDALONE.md tells an operator to run: first the roles, which belong to the server, then the rights in one database. */
const [roles, grants] = ((sql) => {
  const rights = sql.indexOf('-- The first migration runs');
  if (rights < 0) throw new Error(`${file} has changed: say here where the rights in the database begin`);
  return [sql.slice(0, rights), sql.slice(rights)];
})(fs.readFileSync(file, 'utf8'));

/**
 * The tests use the roles that the documentation asks for and no more: an owner that is neither a
 * superuser nor has BYPASSRLS, as on a managed Postgres, and the role of the running service.
 */
export async function createPlainRoles(superuser: Db): Promise<void> {
  await superuser.query(roles);
  for (const { name, password } of [OWNER, RUNTIME]) await superuser.query(`ALTER ROLE ${name} PASSWORD '${password}'`);
}

/** In the database that the superuser is connected to. */
export async function grantPlainRoles(superuser: Db): Promise<void> {
  await superuser.query(grants);
}

export function urlAs(url: string, role: { name: string; password: string }, database?: string): string {
  const u = new URL(url);
  u.username = role.name;
  u.password = role.password;
  if (database) u.pathname = `/${database}`;
  return u.toString();
}
