import { describe, expect, it, jest } from '@jest/globals';
import type { DataSource, QueryRunner } from 'typeorm';
import { RlsContextMismatchError, runAsAdmin, runWithOrg } from './rls-context.js';
import { installRlsOnDataSource } from './rls-query-runner.js';

function makeMockDataSource() {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const runner: Partial<QueryRunner> = {
    isTransactionActive: false,
    startTransaction: jest.fn(async () => {
      (runner as { isTransactionActive: boolean }).isTransactionActive = true;
    }),
    commitTransaction: jest.fn(async () => {
      (runner as { isTransactionActive: boolean }).isTransactionActive = false;
    }),
    rollbackTransaction: jest.fn(async () => {
      (runner as { isTransactionActive: boolean }).isTransactionActive = false;
    }),
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (/SELECT FAIL/i.test(sql)) throw new Error('boom');
      return [{ ok: 1 }];
    }) as unknown as QueryRunner['query'],
  };

  const ds = {
    createQueryRunner: () => runner as QueryRunner,
  } as unknown as DataSource;

  installRlsOnDataSource(ds);
  return { ds, calls };
}

describe('installRlsOnDataSource', () => {
  it('runs unauthenticated standalone queries directly with zero extra round-trips', async () => {
    const { ds, calls } = makeMockDataSource();
    const qr = ds.createQueryRunner();
    await qr.query('SELECT 1');
    expect(calls).toEqual([{ sql: 'SELECT 1', params: undefined }]);
  });

  it('wraps standalone scoped queries in BEGIN + set_config(local=true) + COMMIT', async () => {
    const { ds, calls } = makeMockDataSource();
    const qr = ds.createQueryRunner();
    await runWithOrg('org-1', () => qr.query('SELECT * FROM usage_events'));
    expect(calls.map((c) => c.sql)).toEqual([
      'BEGIN',
      `SELECT set_config('app.scope', $1, true), set_config('app.org_id', $2, true)`,
      'SELECT * FROM usage_events',
      'COMMIT',
    ]);
    expect(calls[1].params).toEqual(['org', 'org-1']);
  });

  it('rolls back standalone scoped micro-transaction on query error', async () => {
    const { ds, calls } = makeMockDataSource();
    const qr = ds.createQueryRunner();
    await expect(runAsAdmin(() => qr.query('SELECT FAIL'))).rejects.toThrow('boom');
    expect(calls.map((c) => c.sql)).toEqual([
      'BEGIN',
      `SELECT set_config('app.scope', $1, true), set_config('app.org_id', $2, true)`,
      'SELECT FAIL',
      'ROLLBACK',
    ]);
    expect(calls[1].params).toEqual(['admin', '']);
  });

  it('binds GUCs on startTransaction and rejects mid-transaction tenant switching', async () => {
    const { ds, calls } = makeMockDataSource();
    const qr = ds.createQueryRunner();

    await runWithOrg('org-a', async () => {
      await qr.startTransaction();
      await qr.query('SELECT * FROM usage_events');
      await expect(runWithOrg('org-b', () => qr.query('SELECT * FROM usage_events'))).rejects.toThrow(
        RlsContextMismatchError,
      );
      await qr.commitTransaction();
    });

    expect(calls[0].params).toEqual(['org', 'org-a']);
    expect(calls[1].sql).toBe('SELECT * FROM usage_events');
  });
});
