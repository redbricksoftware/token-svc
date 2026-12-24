/**
 * Unit tests for AdminBootstrapService (token-svc-9).
 *
 * Priority: the unique-violation race branch — two pods both see "no admin keys"
 * and race to INSERT; the second pod hits the partial unique index (23505) and
 * must silently succeed rather than propagate the error.
 */

import { QueryFailedError } from 'typeorm';
import { AdminBootstrapService } from './admin-bootstrap.service.js';

const ADMIN_KEY = 'tok_admin_e2e_bootstrap_key_test';

function makeRepo(options: { count: number; saveErr?: unknown }) {
  return {
    count: jest.fn().mockResolvedValue(options.count),
    save: options.saveErr ? jest.fn().mockRejectedValue(options.saveErr) : jest.fn().mockResolvedValue({}),
    create: jest.fn().mockReturnValue({}),
  };
}

describe('AdminBootstrapService', () => {
  const originalKey = process.env.ADMIN_BOOTSTRAP_KEY;

  beforeEach(() => {
    process.env.ADMIN_BOOTSTRAP_KEY = ADMIN_KEY;
  });

  afterEach(() => {
    process.env.ADMIN_BOOTSTRAP_KEY = originalKey;
  });

  it('skips bootstrap when an active admin key already exists', async () => {
    const repo = makeRepo({ count: 1 });
    const svc = new AdminBootstrapService(repo as never);

    await svc.onModuleInit();

    expect(repo.save).not.toHaveBeenCalled();
  });

  it('inserts bootstrap key when no admin keys exist', async () => {
    const repo = makeRepo({ count: 0 });
    const svc = new AdminBootstrapService(repo as never);

    await svc.onModuleInit();

    expect(repo.save).toHaveBeenCalledTimes(1);
  });

  it('unique-violation race (23505): second pod collapses to no-op without throwing', async () => {
    // Simulate: count=0 (no keys), but save() throws a PG 23505 unique violation.
    const uniqueErr = Object.assign(new QueryFailedError('INSERT', [], new Error('duplicate key')), { code: '23505' });
    const repo = makeRepo({ count: 0, saveErr: uniqueErr });
    const svc = new AdminBootstrapService(repo as never);

    // Must resolve without throwing — the second pod recognises the race and logs.
    await expect(svc.onModuleInit()).resolves.toBeUndefined();
    expect(repo.save).toHaveBeenCalledTimes(1);
  });

  it('propagates non-23505 errors from save()', async () => {
    const otherErr = Object.assign(new QueryFailedError('INSERT', [], new Error('other pg error')), { code: '42P01' });
    const repo = makeRepo({ count: 0, saveErr: otherErr });
    const svc = new AdminBootstrapService(repo as never);

    await expect(svc.onModuleInit()).rejects.toThrow(QueryFailedError);
  });

  it('skips insert and warns when ADMIN_BOOTSTRAP_KEY is unset', async () => {
    delete process.env.ADMIN_BOOTSTRAP_KEY;
    const repo = makeRepo({ count: 0 });
    const svc = new AdminBootstrapService(repo as never);

    await svc.onModuleInit();

    expect(repo.save).not.toHaveBeenCalled();
  });

  it('throws when ADMIN_BOOTSTRAP_KEY does not start with tok_admin_', async () => {
    process.env.ADMIN_BOOTSTRAP_KEY = 'bad-prefix-key';
    const repo = makeRepo({ count: 0 });
    const svc = new AdminBootstrapService(repo as never);

    await expect(svc.onModuleInit()).rejects.toThrow('"tok_admin_"');
  });
});
