import type { DataSource } from 'typeorm';
import { bindOwnerPolicies } from './rls/owner-policies.js';

/**
 * Runs what is pending, and returns how many that were.
 *
 * A CREATE INDEX CONCURRENTLY that failed leaves an index behind that does not work.
 * The migration has IF NOT EXISTS, so the next run would take it for a finished one and
 * record the migration. So it stops first.
 *
 * Also when nothing is pending, the policies for the owner of the tables are made to fit the present
 * owner: a change of the owner or a restore as another role leaves them with the old one.
 */
export async function runMigrations(dataSource: DataSource): Promise<number> {
  const invalid = await dataSource.query<Array<{ name: string }>>(
    `SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE NOT i.indisvalid AND c.relkind = 'i' AND c.relnamespace = current_schema()::regnamespace ORDER BY 1`,
  );
  if (invalid.length > 0) {
    throw new Error(
      `Nothing has run, because these indexes are not usable: ${invalid.map((i) => i.name).join(', ')}. If nobody is building one right now, its build failed: fix the cause (a unique index needs unique rows), remove it with DROP INDEX CONCURRENTLY and run this again.`,
    );
  }
  const { length } = await dataSource.runMigrations({ transaction: 'each' });
  await bindOwnerPolicies(dataSource);
  return length;
}
