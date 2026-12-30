/**
 * Unit tests for ApiKeyService.
 *
 * ESM note: `jest.mock()` does not intercept static ESM imports. We use
 * `jestEsm.unstable_mockModule` + dynamic `import()` (the documented jest-ESM
 * pattern) so that the bcrypt mock is active when the SUT imports it.
 * The ambient `jest` global is exposed by test-support/jest-esm-globals.ts.
 */
import { jest as jestEsm } from '@jest/globals';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { IsNull } from 'typeorm';
import type { EntityManager, Repository } from 'typeorm';
import type { ApiKey } from '../entities/api-key.entity.js';
import { decodeCursor, encodeCursor } from '../../shared/opaque-cursor.helper.js';

const mockBcryptCompare = jest.fn() as jest.MockedFunction<(data: string, hash: string) => Promise<boolean>>;
const mockBcryptHash = jest.fn() as jest.MockedFunction<(data: string, saltOrRounds: number) => Promise<string>>;

jestEsm.unstable_mockModule('bcrypt', () => ({
  default: { compare: mockBcryptCompare, hash: mockBcryptHash },
  compare: mockBcryptCompare,
  hash: mockBcryptHash,
}));

const { ApiKeyService } = await import('./api-key.service.js');

/**
 * Build a mock QueryBuilder chain for listByScope() — chainable where/andWhere/
 * orderBy/addOrderBy/take all return `this`; getMany() resolves the terminal
 * result. Mirrors the pattern already used for QueryBuilder mocking elsewhere
 * in this repo (catalog.service.spec.ts's mockQueryBuilder).
 */
function makeQueryBuilder(rows: ApiKey[]): { qb: Record<string, jest.Mock>; getMany: jest.Mock } {
  const getMany = jest.fn().mockResolvedValue(rows);
  const qb: Record<string, jest.Mock> = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getMany,
  };
  return { qb, getMany };
}

function makeRepo(
  affected: number,
  findResult: ApiKey[] = [],
  opts?: { findOneResult?: ApiKey | null; queryBuilderRows?: ApiKey[] },
): { repo: Repository<ApiKey>; update: jest.Mock; find: jest.Mock; findOne: jest.Mock; queryBuilder: { qb: Record<string, jest.Mock>; getMany: jest.Mock } } {
  const update = jest.fn().mockResolvedValue({ affected });
  const find = jest.fn().mockResolvedValue(findResult);
  const findOne = jest.fn().mockResolvedValue(opts?.findOneResult ?? null);
  const save = jest.fn();
  const create = jest.fn().mockReturnValue({});
  const queryBuilder = makeQueryBuilder(opts?.queryBuilderRows ?? []);
  const createQueryBuilder = jest.fn().mockReturnValue(queryBuilder.qb);
  return {
    repo: { update, find, findOne, save, create, createQueryBuilder } as unknown as Repository<ApiKey>,
    update,
    find,
    findOne,
    queryBuilder,
  };
}

/**
 * Build a mock repo whose manager.transaction() invokes the callback with a
 * controlled EntityManager mock.  This wires the new TOCTOU-safe path for
 * revokeAdminKey tests.
 *
 * @param activeAdmins  — set returned by manager.find (the locked active-admin snapshot)
 * @param findOneResult — result of manager.findOne (used for already-revoked / 404 path)
 */
function makeRepoWithTransaction(
  activeAdmins: ApiKey[],
  findOneResult: ApiKey | null,
): {
  repo: Repository<ApiKey>;
  managerFind: jest.Mock;
  managerFindOne: jest.Mock;
  managerUpdate: jest.Mock;
} {
  const managerFind = jest.fn().mockResolvedValue(activeAdmins);
  const managerFindOne = jest.fn().mockResolvedValue(findOneResult);
  const managerUpdate = jest.fn().mockResolvedValue({ affected: 1 });

  const manager: Partial<EntityManager> = {
    find: managerFind,
    findOne: managerFindOne,
    update: managerUpdate,
  };

  const transaction = jest.fn().mockImplementation(async (cb: (m: EntityManager) => Promise<void>) => {
    return cb(manager as EntityManager);
  });

  const repo = {
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    find: jest.fn().mockResolvedValue([]),
    save: jest.fn(),
    create: jest.fn().mockReturnValue({}),
    manager: { transaction },
  } as unknown as Repository<ApiKey>;

  return { repo, managerFind, managerFindOne, managerUpdate };
}

describe('ApiKeyService.revoke — org scoping (IDOR)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('updates with an { id, orgId, revokedAt: IsNull() } predicate', async () => {
    const { repo, update } = makeRepo(1);
    const svc = new ApiKeyService(repo);
    await svc.revoke('key-1', 'org-1');
    expect(update).toHaveBeenCalledTimes(1);
    const [predicate, patch] = update.mock.calls[0] as [Record<string, unknown>, { revokedAt: unknown }];
    expect(predicate).toEqual({ id: 'key-1', orgId: 'org-1', revokedAt: IsNull() });
    expect(patch.revokedAt).toBeInstanceOf(Date);
  });

  it('throws NotFoundException when no row matches the org-scoped predicate and the key truly does not exist', async () => {
    // affected===0 (update matched nothing) AND findOne (existence check) also
    // finds nothing under this org — genuinely not found, not just already-revoked.
    const { repo } = makeRepo(0, [], { findOneResult: null });
    const svc = new ApiKeyService(repo);
    await expect(svc.revoke('key-1', 'org-other')).rejects.toBeInstanceOf(NotFoundException);
  });

  // Fix 1 (SEV-L): code-layer guard against a null/empty orgId bypassing the
  // last-admin guard entirely.  repo.update must NOT be called in either case.
  it('throws BadRequestException and does not call update when orgId is empty string', async () => {
    const { repo, update } = makeRepo(1);
    const svc = new ApiKeyService(repo);
    await expect(svc.revoke('key-1', '')).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it('throws BadRequestException and does not call update when orgId is null (cast)', async () => {
    const { repo, update } = makeRepo(1);
    const svc = new ApiKeyService(repo);
    await expect(svc.revoke('key-1', null as unknown as string)).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });
});

// apikeyservic-1-3: re-revoking an already-revoked org key must not clobber
// the original revoked_at — mirrors revokeAdminKey's forensic-stability contract.
describe('ApiKeyService.revoke — forensic stability on re-revoke (apikeyservic-1-3)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('is idempotent when the key is already revoked — resolves without throwing, does not advance revokedAt', async () => {
    const originalRevokedAt = new Date('2026-01-01T00:00:00Z');
    const alreadyRevoked = {
      id: 'key-1',
      orgId: 'org-1',
      revokedAt: originalRevokedAt,
    } as ApiKey;
    // The revokedAt:IsNull() predicate matches nothing (row is already revoked) → affected 0.
    const { repo, update, findOne } = makeRepo(0, [], { findOneResult: alreadyRevoked });
    const svc = new ApiKeyService(repo);

    await expect(svc.revoke('key-1', 'org-1')).resolves.toBeUndefined();

    // Exactly one update attempt (the atomic IsNull()-guarded one) — no second
    // "just set revokedAt unconditionally" call that would clobber the original.
    expect(update).toHaveBeenCalledTimes(1);
    expect(findOne).toHaveBeenCalledWith({ where: { id: 'key-1', orgId: 'org-1' } });
    // The record returned by the existence check still carries the ORIGINAL timestamp —
    // proves the service never issued a second write to advance it.
    expect(alreadyRevoked.revokedAt).toBe(originalRevokedAt);
  });

  it('a genuinely unknown key under this org still 404s (existence check does not mask a real not-found)', async () => {
    const { repo, findOne } = makeRepo(0, [], { findOneResult: null });
    const svc = new ApiKeyService(repo);
    await expect(svc.revoke('no-such-key', 'org-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(findOne).toHaveBeenCalledWith({ where: { id: 'no-such-key', orgId: 'org-1' } });
  });
});

describe('ApiKeyService.verify — what a wrong key costs (token-svc-002-01)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('a key that nobody has costs no bcrypt', async () => {
    const { repo } = makeRepo(0, []);
    expect(await new ApiKeyService(repo).verify('tok_admin_unknownprefix00garbage')).toBeNull();
    expect(mockBcryptCompare).not.toHaveBeenCalled();
  });

  it('a key with a digest needs no bcrypt either', async () => {
    const known = { id: 'key-1', keyDigest: 'x', scope: 'admin' as const, orgId: null } as ApiKey;
    const { repo } = makeRepo(1, [], { findOneResult: known });
    expect(await new ApiKeyService(repo).verify('tok_admin_knownprefix12345678')).toBe(known);
    expect(mockBcryptCompare).not.toHaveBeenCalled();
  });
});

describe('ApiKeyService.verify — verified-key cache (TOKSVC-PERF-001)', () => {
  const PLAINTEXT = 'tok_admin_hotkeyplaintext0000000000';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.API_KEY_VERIFY_CACHE_TTL_MS;
    delete process.env.API_KEY_VERIFY_CACHE_MAX_ENTRIES;
  });

  it('skips bcrypt entirely on a repeated verify() of the same hot key', async () => {
    const fakeKey = { id: 'key-hot', keyHash: '$2b$12$abc', scope: 'admin' as const, orgId: null } as ApiKey;
    mockBcryptCompare.mockResolvedValue(true);
    const { repo, find } = makeRepo(1, [fakeKey]);
    const svc = new ApiKeyService(repo);

    const first = await svc.verify(PLAINTEXT);
    const second = await svc.verify(PLAINTEXT);

    expect(first).toBe(fakeKey);
    expect(second).toBe(fakeKey);
    // First call pays the DB lookup + bcrypt cost; the second is a pure cache hit.
    expect(find).toHaveBeenCalledTimes(1);
    expect(mockBcryptCompare).toHaveBeenCalledTimes(1);
  });

  it('a wrong secret never benefits from another key caching the same prefix — still rejected via a real bcrypt compare', async () => {
    const fakeKey = { id: 'key-hot', keyHash: '$2b$12$abc', scope: 'admin' as const, orgId: null } as ApiKey;
    mockBcryptCompare.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const { repo } = makeRepo(1, [fakeKey]);
    const svc = new ApiKeyService(repo);

    const correct = await svc.verify(PLAINTEXT);
    expect(correct).toBe(fakeKey);

    // Same 16-char prefix, different secret — SHA-256(plaintext) differs, so this
    // cannot hit the cache entry created above; it must fall through to bcrypt.
    const wrongAttempt = await svc.verify('tok_admin_hotkeyplaintextWRONGSECRET');
    expect(wrongAttempt).toBeNull();
    expect(mockBcryptCompare).toHaveBeenCalledTimes(2);
    expect(mockBcryptCompare).toHaveBeenNthCalledWith(2, 'tok_admin_hotkeyplaintextWRONGSECRET', fakeKey.keyHash);
  });

  it('a revoked key stops working on the very next verify() — cache is actively evicted, not just left to expire', async () => {
    const fakeKey = { id: 'key-hot', keyHash: '$2b$12$abc', scope: 'org' as const, orgId: 'org-1' } as ApiKey;
    mockBcryptCompare.mockResolvedValue(true);
    let revoked = false;
    const find = jest.fn().mockImplementation(() => Promise.resolve(revoked ? [] : [fakeKey]));
    const update = jest.fn().mockImplementation(() => {
      revoked = true;
      return Promise.resolve({ affected: 1 });
    });
    const repo = { find, findOne: jest.fn().mockResolvedValue(null), update, save: jest.fn(), create: jest.fn().mockReturnValue({}) } as unknown as Repository<ApiKey>;
    const svc = new ApiKeyService(repo);

    const before = await svc.verify(PLAINTEXT);
    expect(before).toBe(fakeKey);

    await svc.revoke(fakeKey.id, 'org-1');

    const after = await svc.verify(PLAINTEXT);
    expect(after).toBeNull();
    // Proves the cache entry was evicted rather than just outliving a long TTL —
    // verify() had to re-query the DB, which now reports the key gone.
    expect(find).toHaveBeenCalledTimes(2);
  });

  it('falls back to a full bcrypt re-verify once the cache TTL elapses', async () => {
    process.env.API_KEY_VERIFY_CACHE_TTL_MS = '10';
    const fakeKey = { id: 'key-hot', keyHash: '$2b$12$abc', scope: 'admin' as const, orgId: null } as ApiKey;
    mockBcryptCompare.mockResolvedValue(true);
    const { repo } = makeRepo(1, [fakeKey]);
    const svc = new ApiKeyService(repo);

    await svc.verify(PLAINTEXT);
    expect(mockBcryptCompare).toHaveBeenCalledTimes(1);

    await new Promise((resolve) => setTimeout(resolve, 25));

    await svc.verify(PLAINTEXT);
    expect(mockBcryptCompare).toHaveBeenCalledTimes(2);
  });

  it('bounds cache size — evicts the oldest entry rather than growing unbounded', async () => {
    process.env.API_KEY_VERIFY_CACHE_MAX_ENTRIES = '1';
    const keyA = { id: 'key-a', keyHash: '$2b$12$aaa', scope: 'admin' as const, orgId: null } as ApiKey;
    const keyB = { id: 'key-b', keyHash: '$2b$12$bbb', scope: 'admin' as const, orgId: null } as ApiKey;
    mockBcryptCompare.mockResolvedValue(true);
    const find = jest.fn().mockImplementation((opts: { where: { keyPrefix: string } }) => Promise.resolve(opts.where.keyPrefix.includes('AAA') ? [keyA] : [keyB]));
    const repo = { find, findOne: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({ affected: 1 }), save: jest.fn(), create: jest.fn().mockReturnValue({}) } as unknown as Repository<ApiKey>;
    const svc = new ApiKeyService(repo);

    await svc.verify('tok_admin_AAAAAAplaintext'); // caches A (size 1)
    await svc.verify('tok_admin_BBBBBBplaintext'); // caches B, evicting A (max entries = 1)
    expect(mockBcryptCompare).toHaveBeenCalledTimes(2);

    await svc.verify('tok_admin_AAAAAAplaintext'); // A was evicted — must re-verify via bcrypt
    expect(mockBcryptCompare).toHaveBeenCalledTimes(3);
  });

  it('never stores the plaintext secret in the cache', async () => {
    const fakeKey = { id: 'key-hot', keyHash: '$2b$12$abc', scope: 'admin' as const, orgId: null } as ApiKey;
    mockBcryptCompare.mockResolvedValue(true);
    const { repo } = makeRepo(1, [fakeKey]);
    const svc = new ApiKeyService(repo);

    await svc.verify(PLAINTEXT);

    const cache = (svc as unknown as { verifyCache: Map<string, { record: ApiKey; expiresAt: number }> }).verifyCache;
    expect(cache.size).toBe(1);
    for (const [digest, entry] of cache) {
      expect(digest).not.toBe(PLAINTEXT);
      expect(JSON.stringify(entry)).not.toContain(PLAINTEXT);
    }
  });
});

describe('ApiKeyService.issue — duplicate active name → 409 ConflictException (AUTH-5, Fix 1)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('throws ConflictException when repo.save throws a 23505 unique violation', async () => {
    mockBcryptHash.mockResolvedValue('$2b$12$hash');
    const { repo } = makeRepo(0);
    // Simulate the partial unique index (name, scope=admin, revoked_at IS NULL) firing.
    const pgError = Object.assign(new Error('duplicate key value'), { code: '23505' });
    // QueryFailedError check: the service uses `err instanceof QueryFailedError`.
    // In unit tests we can't import the real QueryFailedError easily with mocked ESM,
    // so we attach the expected shape — the code check is what matters.
    // We need to make the instanceof check pass. Patch the prototype chain.
    const { QueryFailedError } = await import('typeorm');
    Object.setPrototypeOf(pgError, QueryFailedError.prototype);
    (repo.save as jest.Mock).mockRejectedValue(pgError);

    const svc = new ApiKeyService(repo);
    await expect(svc.issue({ scope: 'admin', orgId: null, name: 'dup-name' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('re-throws non-23505 errors from repo.save', async () => {
    mockBcryptHash.mockResolvedValue('$2b$12$hash');
    const { repo } = makeRepo(0);
    const otherError = new Error('unexpected DB error');
    (repo.save as jest.Mock).mockRejectedValue(otherError);

    const svc = new ApiKeyService(repo);
    await expect(svc.issue({ scope: 'admin', orgId: null, name: 'any' })).rejects.toBe(otherError);
  });

  // apikeyservic-1-4: issue() serves both scope='admin' and scope='org' — the
  // 409 message must name whichever scope actually triggered it, not hardcode "admin".
  it('words the 409 message as "admin" for an admin-scope conflict', async () => {
    mockBcryptHash.mockResolvedValue('$2b$12$hash');
    const { repo } = makeRepo(0);
    const pgError = Object.assign(new Error('duplicate key value'), { code: '23505' });
    const { QueryFailedError } = await import('typeorm');
    Object.setPrototypeOf(pgError, QueryFailedError.prototype);
    (repo.save as jest.Mock).mockRejectedValue(pgError);

    const svc = new ApiKeyService(repo);
    await expect(svc.issue({ scope: 'admin', orgId: null, name: 'dup-name' })).rejects.toThrow('An active admin key with that name already exists');
  });

  it('words the 409 message as "org" for an org-scope conflict', async () => {
    mockBcryptHash.mockResolvedValue('$2b$12$hash');
    const { repo } = makeRepo(0);
    const pgError = Object.assign(new Error('duplicate key value'), { code: '23505' });
    const { QueryFailedError } = await import('typeorm');
    Object.setPrototypeOf(pgError, QueryFailedError.prototype);
    (repo.save as jest.Mock).mockRejectedValue(pgError);

    const svc = new ApiKeyService(repo);
    await expect(svc.issue({ scope: 'org', orgId: 'org-1', name: 'dup-name' })).rejects.toThrow('An active org key with that name already exists');
  });
});

/**
 * revokeAdminKey — TOCTOU-safe transactional guard (AUTH-11)
 *
 * The method now opens a transaction, issues SELECT ... FOR UPDATE on the full
 * active-admin set, and only proceeds if the active count > 1.  These tests
 * mock manager.transaction to invoke the callback synchronously so we can
 * assert on the inner mock calls without a real DB.
 */
describe('ApiKeyService.revokeAdminKey — admin-scoped revoke (AUTH-5, AUTH-11)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // ── (a) Last active admin → ConflictException ──────────────────────────────
  it('(a) throws ConflictException when target is the only active admin key', async () => {
    const onlyKey = {
      id: 'key-admin-only',
      scope: 'admin' as const,
      revokedAt: null,
      orgId: null,
      keyPrefix: 'tok_admin_only1',
      name: 'the-only-key',
    } as ApiKey;

    // active set has exactly 1 entry (the target itself)
    const { repo } = makeRepoWithTransaction([onlyKey], null);
    const svc = new ApiKeyService(repo);

    await expect(svc.revokeAdminKey('key-admin-only', 'actor-key')).rejects.toBeInstanceOf(ConflictException);
  });

  // ── (b) Two active admins, target in set → revoke succeeds ────────────────
  it('(b) revokes the target when two active admin keys exist (manager.update called)', async () => {
    const keyA = {
      id: 'key-admin-A',
      scope: 'admin' as const,
      revokedAt: null,
      orgId: null,
      keyPrefix: 'tok_admin_aaaa',
      name: 'key-a',
    } as ApiKey;
    const keyB = {
      id: 'key-admin-B',
      scope: 'admin' as const,
      revokedAt: null,
      orgId: null,
      keyPrefix: 'tok_admin_bbbb',
      name: 'key-b',
    } as ApiKey;

    const { repo, managerUpdate } = makeRepoWithTransaction([keyA, keyB], null);
    const svc = new ApiKeyService(repo);

    await svc.revokeAdminKey('key-admin-A', 'actor-key');

    expect(managerUpdate).toHaveBeenCalledTimes(1);
    const [entity, predicate, patch] = managerUpdate.mock.calls[0] as [unknown, Record<string, unknown>, { revokedAt: unknown }];
    void entity; // TypeORM update(Entity, where, partialEntity)
    expect(predicate).toEqual({ id: 'key-admin-A', scope: 'admin' });
    expect(patch.revokedAt).toBeInstanceOf(Date);
  });

  // ── (c) Target already revoked → idempotent no-op (manager.update NOT called) ──
  it('(c) is idempotent when target is already revoked — manager.update NOT called, revoked_at not advanced', async () => {
    const originalRevokedAt = new Date('2026-01-01T00:00:00Z');
    const revokedKey = {
      id: 'key-admin-2',
      scope: 'admin' as const,
      revokedAt: originalRevokedAt,
      orgId: null,
      keyPrefix: 'tok_admin_abc2',
      name: 'already-revoked',
    } as ApiKey;

    // Active set does NOT contain the target (it's already revoked);
    // findOne returns it with a non-null revokedAt.
    const { repo, managerUpdate } = makeRepoWithTransaction([], revokedKey);
    const svc = new ApiKeyService(repo);

    await expect(svc.revokeAdminKey('key-admin-2')).resolves.toBeUndefined();
    // update must NOT be called — revoked_at must not be advanced
    expect(managerUpdate).not.toHaveBeenCalled();
  });

  // ── (d) Unknown id (not in active set, findOne null) → NotFoundException ──
  it('(d) throws NotFoundException when key does not exist (scope=admin)', async () => {
    // Active set is empty, findOne also returns null
    const { repo, managerUpdate } = makeRepoWithTransaction([], null);
    const svc = new ApiKeyService(repo);

    await expect(svc.revokeAdminKey('no-such-key')).rejects.toBeInstanceOf(NotFoundException);
    expect(managerUpdate).not.toHaveBeenCalled();
  });

  // ── (e) Org-scoped key id → NotFoundException (scope predicate prevents revoke) ──
  it('cannot be used to revoke an org-scoped key (scope predicate prevents it)', async () => {
    // Active admin set is empty (org key not found there); findOne also returns null
    // because the predicate includes scope='admin'
    const { repo, managerUpdate } = makeRepoWithTransaction([], null);
    const svc = new ApiKeyService(repo);

    await expect(svc.revokeAdminKey('org-key-id')).rejects.toBeInstanceOf(NotFoundException);
    expect(managerUpdate).not.toHaveBeenCalled();
  });

  // ── (f) Verify the pessimistic_write lock option is passed ─────────────────
  it('passes pessimistic_write lock mode to manager.find (the serialization point)', async () => {
    const keyA = {
      id: 'key-admin-A',
      scope: 'admin' as const,
      revokedAt: null,
      orgId: null,
      keyPrefix: 'tok_admin_aaaa',
      name: 'key-a',
    } as ApiKey;
    const keyB = {
      id: 'key-admin-B',
      scope: 'admin' as const,
      revokedAt: null,
      orgId: null,
      keyPrefix: 'tok_admin_bbbb',
      name: 'key-b',
    } as ApiKey;

    const { repo, managerFind } = makeRepoWithTransaction([keyA, keyB], null);
    const svc = new ApiKeyService(repo);

    await svc.revokeAdminKey('key-admin-A', 'actor');

    expect(managerFind).toHaveBeenCalledTimes(1);
    const [, findOptions] = managerFind.mock.calls[0] as [unknown, { lock?: { mode: string } }];
    expect(findOptions?.lock?.mode).toBe('pessimistic_write');
  });
});

describe('ApiKeyService.listByScope — cursor validation (AUTH-7)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('throws BadRequestException on a garbage cursor string', async () => {
    const { repo } = makeRepo(0, []);
    const svc = new ApiKeyService(repo);
    await expect(svc.listByScope('admin', { cursor: 'not-a-date' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('throws BadRequestException on a cursor that is a number string but not ISO', async () => {
    const { repo } = makeRepo(0, []);
    const svc = new ApiKeyService(repo);
    await expect(svc.listByScope('org', { cursor: 'NaN' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('throws BadRequestException on a validly-encoded cursor missing the id field (apikeyservic-1-2)', async () => {
    const { repo } = makeRepo(0, []);
    const svc = new ApiKeyService(repo);
    const cursor = encodeCursor({ createdAt: new Date().toISOString() }); // no id
    await expect(svc.listByScope('admin', { cursor })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('throws BadRequestException on a validly-encoded cursor whose id is not a UUID (apikeyservic-1-2)', async () => {
    const { repo } = makeRepo(0, []);
    const svc = new ApiKeyService(repo);
    const cursor = encodeCursor({ createdAt: new Date().toISOString(), id: 'not-a-uuid' });
    await expect(svc.listByScope('admin', { cursor })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts a valid opaque {createdAt, id} cursor without throwing', async () => {
    const { repo } = makeRepo(0, [], { queryBuilderRows: [] });
    const svc = new ApiKeyService(repo);
    const cursor = encodeCursor({ createdAt: new Date().toISOString(), id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' });
    await expect(svc.listByScope('admin', { cursor })).resolves.toBeDefined();
  });
});

// apikeyservic-1-2: non-unique createdAt-only cursor silently dropped boundary
// rows. The fix is a composite (createdAt, id) keyset — verify the query and
// the emitted cursor both carry BOTH fields, not createdAt alone.
describe('ApiKeyService.listByScope — composite (createdAt, id) keyset pagination (apikeyservic-1-2)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const SHARED_CREATED_AT = new Date('2026-01-01T00:00:00.000Z');
  const keyA = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', createdAt: SHARED_CREATED_AT, scope: 'org' as const, orgId: 'org-1' } as ApiKey;
  const keyB = { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', createdAt: SHARED_CREATED_AT, scope: 'org' as const, orgId: 'org-1' } as ApiKey;

  it('orders by createdAt DESC then id DESC (a total order, unlike createdAt alone)', async () => {
    const { repo, queryBuilder } = makeRepo(0, [], { queryBuilderRows: [] });
    const svc = new ApiKeyService(repo);
    await svc.listByScope('org');
    expect(queryBuilder.qb.orderBy).toHaveBeenCalledWith('k.createdAt', 'DESC');
    expect(queryBuilder.qb.addOrderBy).toHaveBeenCalledWith('k.id', 'DESC');
  });

  it('nextCursor encodes BOTH createdAt and id of the boundary row, not createdAt alone', async () => {
    // limit 1, but the QB lookahead (take: limit+1) returns 2 rows sharing the same createdAt.
    const { repo } = makeRepo(0, [], { queryBuilderRows: [keyA, keyB] });
    const svc = new ApiKeyService(repo);
    const { items, nextCursor } = await svc.listByScope('org', { limit: 1 });
    expect(items).toEqual([keyA]);
    expect(nextCursor).not.toBeNull();
    const decoded = decodeCursor<{ createdAt: string; id: string }>(nextCursor!);
    // The old bug: cursor carried createdAt only. If id were dropped here, a
    // second key sharing keyA's createdAt could never be distinguished as
    // "before" vs "after" the boundary — proving the fix requires asserting id
    // is present and correct, not just that SOME cursor was produced.
    expect(decoded).toEqual({ createdAt: keyA.createdAt.toISOString(), id: keyA.id });
  });

  it('uses a composite (createdAt, id) row-value predicate on the next page — not a plain createdAt-only filter', async () => {
    const { repo, queryBuilder } = makeRepo(0, [], { queryBuilderRows: [] });
    const svc = new ApiKeyService(repo);
    const cursor = encodeCursor({ createdAt: SHARED_CREATED_AT.toISOString(), id: keyA.id });

    await svc.listByScope('org', { cursor });

    // Must be the tuple comparison, not a single-column LessThan — a
    // single-column predicate is exactly the bug: it excludes (via strict <)
    // OR wrongly includes (via <=) rows sharing the cursor's createdAt,
    // whereas (createdAt, id) < (cAt, cId) correctly orders same-createdAt rows by id.
    expect(queryBuilder.qb.andWhere).toHaveBeenCalledWith('(k.createdAt, k.id) < (:cAt, :cId)', {
      cAt: SHARED_CREATED_AT,
      cId: keyA.id,
    });
  });

  it("a second key sharing the first page boundary row's createdAt is still returned on the next page (no skip)", async () => {
    // Page 1: limit 1, lookahead returns [keyA, keyB] (same createdAt) → keyA is
    // the page, keyB is the lookahead-only row that produces hasNext + the cursor.
    const { repo: repoPage1 } = makeRepo(0, [], { queryBuilderRows: [keyA, keyB] });
    const svc1 = new ApiKeyService(repoPage1);
    const firstPage = await svc1.listByScope('org', { limit: 1 });
    expect(firstPage.items).toEqual([keyA]);
    expect(firstPage.nextCursor).not.toBeNull();

    // Page 2: a fresh service instance whose QB is scripted to return keyB —
    // the row that, under the OLD createdAt-only `< cursor` scheme, would have
    // been silently excluded (its createdAt equals, not precedes, the cursor's).
    const { repo: repoPage2, queryBuilder: qb2 } = makeRepo(0, [], { queryBuilderRows: [keyB] });
    const svc2 = new ApiKeyService(repoPage2);
    const secondPage = await svc2.listByScope('org', { limit: 1, cursor: firstPage.nextCursor! });

    expect(secondPage.items).toEqual([keyB]);
    // And the predicate that authorized returning keyB was the composite tuple,
    // parameterized with keyA's (createdAt, id) — never a bare createdAt bound.
    expect(qb2.qb.andWhere).toHaveBeenCalledWith('(k.createdAt, k.id) < (:cAt, :cId)', {
      cAt: keyA.createdAt,
      cId: keyA.id,
    });
  });

  it('clamps listByScope limit to 1..200', async () => {
    const { repo: r1, queryBuilder: qb1 } = makeRepo(0, [], { queryBuilderRows: [] });
    await new ApiKeyService(r1).listByScope('org', { limit: 0 });
    expect(qb1.qb.take).toHaveBeenCalledWith(2);

    const { repo: r2, queryBuilder: qb2 } = makeRepo(0, [], { queryBuilderRows: [] });
    await new ApiKeyService(r2).listByScope('org', { limit: 5000 });
    expect(qb2.qb.take).toHaveBeenCalledWith(201);
  });
});

describe('ApiKeyService.verify when the lookup in the database fails', () => {
  const service = (code: string) => {
    const query = jest.fn().mockRejectedValue(Object.assign(new Error('refused'), { code }));
    const repo = { manager: { query }, findOne: jest.fn().mockResolvedValue(null), find: jest.fn().mockResolvedValue([]) };
    return { repo, svc: new ApiKeyService(repo as unknown as Repository<ApiKey>) };
  };

  it('does not take a missing right for a wrong key', async () => {
    await expect(service('42501').svc.verify('tok_live_whatever')).rejects.toThrow('refused');
  });

  it('reads the table where the function does not exist yet', async () => {
    const { repo, svc } = service('42883');
    expect(await svc.verify('tok_live_whatever')).toBeNull();
    expect(repo.findOne).toHaveBeenCalled();
  });
});
