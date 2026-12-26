import type { DataSource, QueryRunner } from 'typeorm';
import {
  getRlsPrincipal,
  principalsEqual,
  RlsContextMismatchError,
  rlsGucValues,
  type RlsPrincipal,
} from './rls-context.js';

const RLS_INSTALLED = Symbol('rls_installed');
const TX_CONTROL_RE = /^\s*(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE\s+SAVEPOINT|SET\s+(?:LOCAL\s+)?|SHOW\s+)/i;

function isTxControlOrSet(sql: string): boolean {
  return TX_CONTROL_RE.test(sql);
}

/**
 * Installs transaction-local PostgreSQL RLS GUC propagation on a TypeORM `DataSource`.
 *
 * Design invariants:
 * 1. Never uses session-scoped `set_config(..., false)` — pooled connections can NEVER bleed tenant context.
 * 2. Inside explicit transactions (`startTransaction`), binds `app.scope` and `app.org_id` with
 *    `set_config(..., true)` immediately after `BEGIN`, and rejects mid-transaction tenant switching
 *    with {@link RlsContextMismatchError}.
 * 3. For standalone single queries (`!isTransactionActive`):
 *    - When `principal.scope === 'none'`, executes directly (zero extra round-trips; RLS fails closed!).
 *    - When `principal.scope !== 'none'`, wraps the query in `BEGIN` -> `set_config(..., true)` ->
 *      `<query>` -> `COMMIT` (or `ROLLBACK` on error) on the same checked-out connection.
 */
export function installRlsOnDataSource(ds: DataSource): DataSource {
  const tagged = ds as DataSource & { [RLS_INSTALLED]?: boolean };
  if (tagged[RLS_INSTALLED]) return ds;
  tagged[RLS_INSTALLED] = true;

  const origCreateQueryRunner = ds.createQueryRunner.bind(ds);

  ds.createQueryRunner = (...args: Parameters<DataSource['createQueryRunner']>): QueryRunner => {
    const runner = origCreateQueryRunner(...args);
    const origStartTx = runner.startTransaction.bind(runner);
    const origCommitTx = runner.commitTransaction.bind(runner);
    const origRollbackTx = runner.rollbackTransaction.bind(runner);
    const origQuery = runner.query.bind(runner);

    let boundPrincipal: RlsPrincipal | null = null;
    let inInternalWrapper = false;
    let txDepth = 0;

    runner.startTransaction = async (...txArgs: Parameters<QueryRunner['startTransaction']>) => {
      const current = getRlsPrincipal();
      if (txDepth === 0) {
        await origStartTx(...txArgs);
        boundPrincipal = current;
        txDepth = 1;
        const [scope, orgId] = rlsGucValues(current);
        if (scope !== '') {
          inInternalWrapper = true;
          try {
            await origQuery(`SELECT set_config('app.scope', $1, true), set_config('app.org_id', $2, true)`, [
              scope,
              orgId,
            ]);
          } finally {
            inInternalWrapper = false;
          }
        }
        return;
      }

      // Nested savepoint: enforce same tenant principal inside the outer transaction.
      if (boundPrincipal && !principalsEqual(boundPrincipal, current)) {
        throw new RlsContextMismatchError(boundPrincipal, current);
      }
      await origStartTx(...txArgs);
      txDepth += 1;
    };

    runner.commitTransaction = async () => {
      try {
        await origCommitTx();
      } finally {
        if (txDepth > 0) txDepth -= 1;
        if (txDepth === 0) boundPrincipal = null;
      }
    };

    runner.rollbackTransaction = async () => {
      try {
        await origRollbackTx();
      } finally {
        if (txDepth > 0) txDepth -= 1;
        if (txDepth === 0) boundPrincipal = null;
      }
    };

    runner.query = async (query: string, parameters?: unknown[], useStructuredResult?: boolean) => {
      if (inInternalWrapper) {
        return origQuery(query, parameters, useStructuredResult);
      }

      const current = getRlsPrincipal();

      if (runner.isTransactionActive || txDepth > 0) {
        if (boundPrincipal && !principalsEqual(boundPrincipal, current) && current.scope !== 'none') {
          throw new RlsContextMismatchError(boundPrincipal, current);
        }
        return origQuery(query, parameters, useStructuredResult);
      }

      // Fail-closed fast path: unauthenticated queries never set GUCs (0 rows on RLS tables).
      if (current.scope === 'none' || isTxControlOrSet(query)) {
        return origQuery(query, parameters, useStructuredResult);
      }

      // Standalone scoped query: wrap in a transaction-local GUC micro-transaction.
      const [scope, orgId] = rlsGucValues(current);
      inInternalWrapper = true;
      try {
        await origQuery('BEGIN');
        try {
          await origQuery(`SELECT set_config('app.scope', $1, true), set_config('app.org_id', $2, true)`, [
            scope,
            orgId,
          ]);
          const result = await origQuery(query, parameters, useStructuredResult);
          await origQuery('COMMIT');
          return result;
        } catch (err) {
          try {
            await origQuery('ROLLBACK');
          } catch {
            // Preserve the original query error if rollback also fails on a broken socket.
          }
          throw err;
        }
      } finally {
        inInternalWrapper = false;
      }
    };

    return runner;
  };

  return ds;
}
