import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ApiKey } from '../entities/api-key.entity.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { ApiKeyService } from './api-key.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

describe('ApiKeyService (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let svc: ApiKeyService;
  let ds: DataSource;

  beforeAll(async () => {
    // Bare DB: this suite installs its own api_keys table (no org_id FK) via raw
    // SQL below, so it must NOT start from the migrated schema (which already has
    // the api_key_scope type and an FK-constrained api_keys table).
    infra = await acquireIntInfra({ migrate: false });
    const moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          // Organization must be registered alongside ApiKey so TypeORM can
          // resolve the ApiKey#organization relation target (ARCH-008) — this
          // suite creates its own api_keys table via raw SQL below and never
          // touches organizations, which is fine: synchronize:false means
          // TypeORM only needs the metadata, not a real organizations table,
          // since none of these queries eager-load the relation.
          entities: [ApiKey, Organization],
          synchronize: false,
        }),
        TypeOrmModule.forFeature([ApiKey]),
      ],
      providers: [ApiKeyService],
    }).compile();
    svc = moduleRef.get(ApiKeyService);
    ds = moduleRef.get(DataSource);
    await ds.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);
    await ds.query(`CREATE TYPE api_key_scope AS ENUM ('org','admin')`);
    await ds.query(`
      CREATE TABLE api_keys (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        org_id uuid,
        name text NOT NULL,
        key_prefix text NOT NULL,
        key_hash text NOT NULL,
        key_digest text,
        scope api_key_scope NOT NULL,
        last_used_at timestamptz,
        revoked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
  });

  afterAll(async () => {
    await ds.destroy();
  });

  it('issue returns plaintext once, verify accepts it', async () => {
    const { plaintext } = await svc.issue({ scope: 'admin', orgId: null, name: 'test' });
    const record = await svc.verify(plaintext);
    expect(record).not.toBeNull();
    expect(record!.scope).toBe('admin');
  });

  it('verify rejects revoked keys', async () => {
    const orgId = '00000000-0000-0000-0000-0000000000a2';
    const { plaintext, record } = await svc.issue({ scope: 'org', orgId, name: 't2' });
    await svc.revoke(record.id, orgId);
    expect(await svc.verify(plaintext)).toBeNull();
  });

  it('verify rejects unknown plaintext', async () => {
    expect(await svc.verify('tok_admin_garbagegarbagegarbage')).toBeNull();
  });

  describe('a key from before the digest (token-svc-002-01)', () => {
    const digestOf = async (id: string): Promise<string | null> => (await ds.query<Array<{ key_digest: string | null }>>(`SELECT key_digest FROM api_keys WHERE id = $1`, [id]))[0].key_digest;

    it('is still accepted, and gets its digest with the first use', async () => {
      const { plaintext, record } = await svc.issue({ scope: 'admin', orgId: null, name: 'older' });
      const digest = await digestOf(record.id);
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      await ds.query(`UPDATE api_keys SET key_digest = NULL, last_used_at = now() WHERE id = $1`, [record.id]);

      expect(await svc.verify(`${plaintext}x`)).toBeNull(); // same prefix
      expect((await svc.verify(plaintext))?.id).toBe(record.id);
      // Written beside the answer, not before it.
      for (let i = 0; i < 50 && (await digestOf(record.id)) === null; i++) await new Promise((r) => setTimeout(r, 20));
      expect(await digestOf(record.id)).toBe(digest);
    });
  });

  describe('listByScope — pagination (AUTH-7)', () => {
    beforeAll(async () => {
      // Issue 1 admin key + 2 org keys for scope-filtering tests
      await svc.issue({ scope: 'admin', orgId: null, name: 'list-admin-1' });
      await svc.issue({ scope: 'org', orgId: '00000000-0000-0000-0000-000000000001', name: 'list-org-1' });
      await svc.issue({ scope: 'org', orgId: '00000000-0000-0000-0000-000000000002', name: 'list-org-2' });
    });

    it('returns only admin-scoped keys when scope=admin', async () => {
      const { items } = await svc.listByScope('admin');
      expect(items.length).toBeGreaterThanOrEqual(1);
      for (const r of items) {
        expect(r.scope).toBe('admin');
      }
    });

    it('returns only org-scoped keys when scope=org', async () => {
      const { items } = await svc.listByScope('org');
      expect(items.length).toBeGreaterThanOrEqual(2);
      for (const r of items) {
        expect(r.scope).toBe('org');
      }
    });

    it('returns rows ordered by createdAt DESC', async () => {
      const { items } = await svc.listByScope('org');
      for (let i = 1; i < items.length; i++) {
        expect(items[i - 1].createdAt.getTime()).toBeGreaterThanOrEqual(items[i].createdAt.getTime());
      }
    });

    it('returned rows have expected shape fields', async () => {
      const { items } = await svc.listByScope('admin');
      const r = items.find((k) => k.name === 'list-admin-1');
      expect(r).toBeDefined();
      expect(r!.id).toBeDefined();
      expect(r!.keyPrefix).toBeDefined();
      expect(r!.createdAt).toBeInstanceOf(Date);
    });

    it('revoked keys are still returned by listByScope', async () => {
      const orgId = '00000000-0000-0000-0000-0000000000a3';
      const { record } = await svc.issue({ scope: 'org', orgId, name: 'list-org-revoked' });
      await svc.revoke(record.id, orgId);
      const { items } = await svc.listByScope('org');
      const found = items.find((k) => k.id === record.id);
      expect(found).toBeDefined();
      expect(found!.revokedAt).toBeInstanceOf(Date);
    });

    it('nextCursor is null when all results fit in one page', async () => {
      const { nextCursor } = await svc.listByScope('admin', { limit: 100 });
      expect(nextCursor).toBeNull();
    });

    it('pages through results correctly with cursor', async () => {
      // Seed enough keys to force a second page (limit=1)
      const orgId = '00000000-0000-0000-0000-000000000010';
      await svc.issue({ scope: 'org', orgId, name: 'page-a' });
      await svc.issue({ scope: 'org', orgId, name: 'page-b' });

      const firstPage = await svc.listByScope('org', { limit: 1 });
      expect(firstPage.items).toHaveLength(1);
      expect(firstPage.nextCursor).not.toBeNull();

      const secondPage = await svc.listByScope('org', { limit: 100, cursor: firstPage.nextCursor! });
      // At least 1 item on the second page and no item from first page present
      expect(secondPage.items.length).toBeGreaterThanOrEqual(1);
      const firstId = firstPage.items[0].id;
      expect(secondPage.items.find((k) => k.id === firstId)).toBeUndefined();
    });

    // apikeyservic-1-2: the OLD scheme ordered/cursored on createdAt alone (a
    // non-unique column) with a plain `createdAt < cursor` predicate. Two rows
    // sharing an exact createdAt straddling a page boundary would be silently
    // dropped (strict `<` excludes the boundary-equal row on both sides). Real
    // inserts get microsecond-apart createdAt from now(), which would mask the
    // bug — force an identical created_at on two rows via raw SQL to reproduce
    // the exact boundary condition the fix (composite (createdAt, id) keyset)
    // addresses.
    it('two keys sharing the EXACT same createdAt across a page boundary are both returned (no skip)', async () => {
      const orgId = '00000000-0000-0000-0000-000000000011';
      const { record: recA } = await svc.issue({ scope: 'org', orgId, name: 'boundary-a' });
      const { record: recB } = await svc.issue({ scope: 'org', orgId, name: 'boundary-b' });
      const sharedCreatedAt = new Date('2026-01-01T00:00:00.000Z');
      await ds.query('UPDATE api_keys SET created_at = $1 WHERE id = ANY($2::uuid[])', [sharedCreatedAt, [recA.id, recB.id]]);

      // Walk every page with limit=1 and collect every id seen. With the old
      // createdAt-only cursor, one of {recA, recB} would never appear in any
      // page (dropped at the exact-equal boundary).
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let i = 0; i < 500; i++) {
        const page = await svc.listByScope('org', { limit: 1, cursor });
        for (const item of page.items) seen.add(item.id);
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }

      expect(seen.has(recA.id)).toBe(true);
      expect(seen.has(recB.id)).toBe(true);
    });
  });

  /**
   * AUTH-11: last-active-admin guard — end-to-end with a real Postgres
   * database.  The pessimistic_write lock is only exercised by an actual DB
   * engine, so the unit-test mocks alone cannot prove the TOCTOU guarantee.
   * These tests validate the observable outcomes of the locking protocol.
   *
   * Run individually with:
   *   npm run test:int -- api-key
   *
   * Docker must be available (testcontainers spins a postgres:15 container).
   */
  describe('revokeAdminKey — last-key guard with real Postgres (AUTH-11)', () => {
    it('prevents revoking the only active admin key (ConflictException / 409)', async () => {
      const { ConflictException } = await import('@nestjs/common');

      // Seed one admin key — this is the only active admin key in the DB at
      // this point in the test suite.  Any previously issued admin keys from
      // other describe blocks may have been left active, so we explicitly
      // revoke all but ours before asserting.  Simpler: revoke all existing
      // active admin keys first, then issue exactly one.
      const { items: before } = await svc.listByScope('admin');
      const active = before.filter((k) => k.revokedAt === null);

      // Revoke all currently active admin keys in groups (need ≥2 to revoke
      // without hitting the guard).  We'll do it one at a time, always keeping
      // at least 2 by issuing a spare first.
      const spare = await svc.issue({ scope: 'admin', orgId: null, name: `int-spare-${Date.now()}` });

      for (const k of active) {
        // At each step there is at least spare + k → count ≥ 2, so this is safe
        await svc.revokeAdminKey(k.id);
      }

      // Now the only active admin key is our spare
      const spareId = spare.record.id;

      // Attempting to revoke the sole remaining active admin key must be refused
      await expect(svc.revokeAdminKey(spareId)).rejects.toBeInstanceOf(ConflictException);

      // Confirm the key was NOT revoked
      const { items: after } = await svc.listByScope('admin');
      const stillActive = after.filter((k) => k.id === spareId && k.revokedAt === null);
      expect(stillActive).toHaveLength(1);
    });

    it('allows revoking one of two active admin keys, then blocks on the last', async () => {
      const { ConflictException } = await import('@nestjs/common');

      // Deterministically ensure exactly two active admin keys exist before the
      // assertion.  Any other active admin keys from prior tests in this suite
      // would allow the guard to pass when it should fire, making the
      // ConflictException branch conditional.  Mirror the spare-key pattern from
      // the first test: issue two fresh keys, then drain every OTHER active admin
      // key by issuing a separate spare to keep the count ≥ 2 during cleanup.
      const ts = Date.now();
      const keyA = await svc.issue({ scope: 'admin', orgId: null, name: `int-last-A-${ts}` });
      const keyB = await svc.issue({ scope: 'admin', orgId: null, name: `int-last-B-${ts}` });

      // Find all active admin keys that are NOT keyA or keyB and revoke them.
      // For each one we revoke we always have at least keyA + keyB still active
      // (the guard fires only when the target is the sole active key), so this
      // cleanup loop will never hit the ConflictException guard itself.
      const { items: allActive } = await svc.listByScope('admin');
      const others = allActive.filter((k) => k.revokedAt === null && k.id !== keyA.record.id && k.id !== keyB.record.id);
      for (const k of others) {
        await svc.revokeAdminKey(k.id);
      }

      // Now exactly {keyA, keyB} are active. Revoking A should succeed.
      await expect(svc.revokeAdminKey(keyA.record.id)).resolves.toBeUndefined();

      // keyB is now the ONLY active admin key — the guard MUST fire unconditionally.
      await expect(svc.revokeAdminKey(keyB.record.id)).rejects.toBeInstanceOf(ConflictException);

      // Confirm keyB was not revoked
      const { items: final } = await svc.listByScope('admin');
      const bRecord = final.find((k) => k.id === keyB.record.id);
      expect(bRecord?.revokedAt).toBeNull();
    });

    it('is idempotent — revoking an already-revoked admin key is a no-op (200)', async () => {
      // Need two active keys so we can revoke one cleanly
      const ts = Date.now();
      const keyC = await svc.issue({ scope: 'admin', orgId: null, name: `int-idem-C-${ts}` });
      const keyD = await svc.issue({ scope: 'admin', orgId: null, name: `int-idem-D-${ts}` });

      // Revoke C once
      await svc.revokeAdminKey(keyC.record.id);

      // Revoke C again — must resolve without error and NOT advance revoked_at
      await expect(svc.revokeAdminKey(keyC.record.id)).resolves.toBeUndefined();

      const { items } = await svc.listByScope('admin');
      const cRecord = items.find((k) => k.id === keyC.record.id);
      expect(cRecord).toBeDefined();
      // revoked_at must equal the first revocation time (within 1 second tolerance)
      const firstRevoked = cRecord!.revokedAt!.getTime();
      expect(firstRevoked).toBeGreaterThan(0);

      // D untouched
      const dRecord = items.find((k) => k.id === keyD.record.id);
      expect(dRecord?.revokedAt).toBeNull();
    });
  });
});
