import type { DataSource } from 'typeorm';
import {
  RLS_MANAGED_TABLES,
  RlsStartupAssertionService,
  shouldEnforceRlsRoleCheck,
} from './rls-startup-assertion.service.js';

/** A database where the functions of the owner work; rls-startup-assertion.int-spec.ts has those where they do not. */
const createQueryRunner = () => ({
  isTransactionActive: true,
  startTransaction: jest.fn(),
  rollbackTransaction: jest.fn(() => Promise.resolve()),
  release: jest.fn(),
  query: jest.fn(() => Promise.resolve([{ id: 'k', last_used_at: new Date(), matches: true }])),
});

describe('RlsStartupAssertionService', () => {
  const origEnv = process.env;

  beforeEach(() => {
    process.env = { ...origEnv };
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('shouldEnforceRlsRoleCheck honors explicit flag and NODE_ENV defaults', () => {
    expect(shouldEnforceRlsRoleCheck({ RLS_ENFORCE_ROLE_CHECK: 'true', NODE_ENV: 'test' })).toBe(true);
    expect(shouldEnforceRlsRoleCheck({ RLS_ENFORCE_ROLE_CHECK: 'false', NODE_ENV: 'production' })).toBe(false);
    expect(shouldEnforceRlsRoleCheck({ NODE_ENV: 'production' })).toBe(true);
    expect(shouldEnforceRlsRoleCheck({ NODE_ENV: 'staging' })).toBe(true);
    expect(shouldEnforceRlsRoleCheck({ NODE_ENV: 'development' })).toBe(false);
  });

  it('skips the check of the role when enforcement is disabled', async () => {
    process.env.RLS_ENFORCE_ROLE_CHECK = 'false';
    const ds = { query: jest.fn(), createQueryRunner } as unknown as DataSource;
    const svc = new RlsStartupAssertionService(ds);
    await svc.onApplicationBootstrap();
    expect(ds.query).not.toHaveBeenCalled();
  });

  it('passes when runtime role is NOSUPERUSER NOBYPASSRLS and all tables have ENABLE + FORCE RLS', async () => {
    process.env.RLS_ENFORCE_ROLE_CHECK = 'true';
    const ds = {
      createQueryRunner,
      query: jest
        .fn()
        .mockResolvedValueOnce([{ rolname: 'token_svc_app', rolsuper: false, rolbypassrls: false }])
        .mockResolvedValueOnce(
          RLS_MANAGED_TABLES.map((tablename) => ({ tablename, rls_enabled: true, rls_forced: true })),
        ),
    } as unknown as DataSource;
    const svc = new RlsStartupAssertionService(ds);
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
  });

  it('throws when current role row is missing', async () => {
    process.env.RLS_ENFORCE_ROLE_CHECK = 'true';
    const ds = { query: jest.fn().mockResolvedValueOnce([]) } as unknown as DataSource;
    const svc = new RlsStartupAssertionService(ds);
    await expect(svc.onApplicationBootstrap()).rejects.toThrow('Unable to inspect current PostgreSQL role');
  });

  it('throws when runtime role has rolsuper or rolbypassrls', async () => {
    process.env.RLS_ENFORCE_ROLE_CHECK = 'true';
    const dsSuper = {
      query: jest.fn().mockResolvedValueOnce([{ rolname: 'postgres', rolsuper: true, rolbypassrls: false }]),
    } as unknown as DataSource;
    await expect(new RlsStartupAssertionService(dsSuper).onApplicationBootstrap()).rejects.toThrow('rolsuper=true');

    const dsBypass = {
      query: jest.fn().mockResolvedValueOnce([{ rolname: 'app_bypass', rolsuper: false, rolbypassrls: true }]),
    } as unknown as DataSource;
    await expect(new RlsStartupAssertionService(dsBypass).onApplicationBootstrap()).rejects.toThrow('rolbypassrls=true');
  });

  it('throws listing all tables missing ENABLE or FORCE RLS', async () => {
    process.env.RLS_ENFORCE_ROLE_CHECK = 'true';
    const rows = RLS_MANAGED_TABLES.slice(2).map((tablename) => ({ tablename, rls_enabled: true, rls_forced: true }));
    rows.push({ tablename: RLS_MANAGED_TABLES[1], rls_enabled: true, rls_forced: false });
    const ds = {
      query: jest
        .fn()
        .mockResolvedValueOnce([{ rolname: 'token_svc_app', rolsuper: false, rolbypassrls: false }])
        .mockResolvedValueOnce(rows),
    } as unknown as DataSource;
    await expect(new RlsStartupAssertionService(ds).onApplicationBootstrap()).rejects.toThrow(
      `${RLS_MANAGED_TABLES[0]}, ${RLS_MANAGED_TABLES[1]}`,
    );
  });
});
