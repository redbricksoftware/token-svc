import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { IsNull, QueryFailedError, Repository } from 'typeorm';
import { ApiKeyClassENUM, ApiKeyScopeModeENUM, type ApiKeyPermission } from '@redbricksoftware/token-svc-sdk/types';
import { ApiKey } from '../entities/api-key.entity.js';
import { defaultPermissionsForKeyClass, defaultScopeModeForKeyClass } from '../permissions.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import { decodeCursor, encodeCursor } from '../../shared/opaque-cursor.helper.js';
import { digestApiKey, generateApiKey, splitApiKey, Scope, BCRYPT_COST, type KeyClass } from './api-key-generator.js';

// Postgres unique-constraint-violation SQLSTATE — mirrors the same constant used
// in admin-bootstrap.service.ts.
const PG_UNIQUE_VIOLATION = '23505';

export interface PageResult<T> {
  items: T[];
  nextCursor: string | null;
}

const DEFAULT_PAGE_SIZE = 50;

/** Shape of the (createdAt, id) keyset cursor for listByScope() (apikeyservic-1-2). */
interface ApiKeyListCursorPayload {
  createdAt: string;
  id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface VerifiedKeyCacheEntry {
  record: ApiKey;
  expiresAt: number;
}

// TOKSVC-PERF-001 defaults. Kept short/small on purpose — see verify()'s cache
// doc comment below for the revocation-latency tradeoff this TTL represents.
const DEFAULT_VERIFY_CACHE_TTL_MS = 30_000;
const DEFAULT_VERIFY_CACHE_MAX_ENTRIES = 5_000;

const PG_UNDEFINED_FUNCTION = '42883';

@Injectable()
export class ApiKeyService {
  private readonly log = new Logger(ApiKeyService.name);

  /**
   * TOKSVC-PERF-001: short-lived verified-key cache so a hot key needs no query.
   * Keyed by SHA-256(plaintext) — never the plaintext itself — so a cache entry
   * never carries recoverable secret material. Only a key that has been verified
   * gets in, so it says nothing about a guessed one.
   *
   * Revocation-latency window: revoke() / revokeAdminKey() actively evict the
   * one entry for that key id (via #evictById) as soon as the DB write
   * commits — but `verifyCache` is a per-process in-memory Map with no
   * cross-pod invalidation (no pub/sub broadcast, no shared cache store), so
   * that eviction only takes effect on the pod that handled the revocation
   * call. Every OTHER pod in the fleet that had already cached the key keeps
   * accepting it until ITS OWN copy of the entry expires. Fleet-wide,
   * revocation is therefore bounded by the TTL below (default 30s, override
   * via API_KEY_VERIFY_CACHE_TTL_MS) — immediate on the handling pod, ≤30s
   * everywhere else — not "effectively immediate". If a future revocation
   * path is ever added without wiring #evictById, this TTL is also the
   * fallback bound for that pod too, rather than a silent, unbounded
   * exposure window.
   */
  private readonly verifyCache = new Map<string, VerifiedKeyCacheEntry>();
  /** digest-by-key-id reverse index, so revoke(id) can evict without ever storing/knowing the plaintext. */
  private readonly verifyCacheIndexById = new Map<string, string>();
  private readonly verifyCacheTtlMs = parsePositiveIntEnv('API_KEY_VERIFY_CACHE_TTL_MS', DEFAULT_VERIFY_CACHE_TTL_MS);
  private readonly verifyCacheMaxEntries = parsePositiveIntEnv('API_KEY_VERIFY_CACHE_MAX_ENTRIES', DEFAULT_VERIFY_CACHE_MAX_ENTRIES);

  constructor(@InjectRepository(ApiKey) private readonly repo: Repository<ApiKey>) {}

  async issue(opts: {
    scope: Scope;
    orgId: string | null;
    name: string;
    actorKeyId?: string;
    keyClass?: KeyClass;
    scopeMode?: 'single_org' | 'org_subtree' | 'platform';
    permissions?: ApiKeyPermission[] | string[];
    expiresAt?: Date | null;
    mcpRole?: 'org_viewer' | 'viewer' | 'operator' | 'billing_admin' | null;
    mcpScopes?: string[] | null;
  }): Promise<{ plaintext: string; record: ApiKey }> {
    const resolvedClass: ApiKeyClassENUM =
      (opts.keyClass as ApiKeyClassENUM | undefined) ??
      (opts.scope === 'admin' ? ApiKeyClassENUM.PLATFORM_OPS : ApiKeyClassENUM.ORG_RUNTIME);
    const resolvedScopeMode: ApiKeyScopeModeENUM =
      (opts.scopeMode as ApiKeyScopeModeENUM | undefined) ?? defaultScopeModeForKeyClass(resolvedClass);
    const resolvedPermissions = opts.permissions ?? defaultPermissionsForKeyClass(resolvedClass);

    const { plaintext, prefix } = generateApiKey(opts.scope, opts.keyClass);
    const keyHash = await bcrypt.hash(plaintext, BCRYPT_COST);
    let record: ApiKey;
    try {
      record = await this.repo.save(
        this.repo.create({
          orgId: opts.orgId,
          scope: opts.scope,
          keyClass: resolvedClass,
          scopeMode: resolvedScopeMode,
          permissions: resolvedPermissions,
          expiresAt: opts.expiresAt ?? null,
          name: opts.name,
          keyPrefix: prefix,
          keyHash,
          keyDigest: digestApiKey(plaintext),
          mcpRole: opts.mcpRole ?? null,
          mcpScopes: opts.mcpScopes ?? null,
        }),
      );
    } catch (err: unknown) {
      // The partial unique index on (name) WHERE scope='admin' AND revoked_at IS NULL
      // (migration 1780300000000) turns a duplicate-name attempt into a 23505.
      // Surface it as a 409 rather than a raw 500 (mirrors admin-bootstrap.service.ts).
      // issue() serves BOTH scope='admin' (this controller) and scope='org' (via
      // admin-organizations.controller) — word the message for whichever scope
      // actually triggered it rather than hardcoding "admin" (apikeyservic-1-4).
      if (err instanceof QueryFailedError && (err as unknown as { code?: string }).code === PG_UNIQUE_VIOLATION) {
        throw new ConflictException(`An active ${opts.scope} key with that name already exists`);
      }
      throw err;
    }
    const actor = opts.actorKeyId ?? 'unknown';
    // Audit: prefix only, never plaintext or hash (AUTH-5)
    this.log.log(`api-key issued: id=${record.id} scope=${record.scope} prefix=${record.keyPrefix} name="${record.name}" actor=${actor}`);
    return { plaintext, record };
  }

  /**
   * Revoke an org-scoped API key by ID.
   *
   * Semantics (apikeyservic-1-3, mirrors revokeAdminKey's forensic stability):
   *   - Key not found under this org → NotFoundException (404)
   *   - Key already revoked → idempotent, resolves without error (200);
   *     the original revoked_at timestamp is NOT overwritten.
   */
  async revoke(id: string, orgId: string): Promise<void> {
    // Code-layer guard: org-scoped revocation MUST carry a real orgId.
    // Admin-key revocation goes exclusively through revokeAdminKey(), which holds
    // the last-active-admin guard.  A missing/empty orgId here would allow a
    // caller to match admin keys (whose org_id IS NULL) and bypass that guard
    // entirely — block it at the code layer regardless of any schema constraint.
    if (!orgId) {
      throw new BadRequestException('orgId is required to revoke an org-scoped key');
    }
    // The revokedAt IS NULL predicate makes this atomic AND forensically safe:
    // it can only ever advance revokedAt on a row that was not yet revoked, so
    // a re-revoke of an already-revoked key never clobbers the original
    // timestamp (regardless of any concurrent caller racing the same id).
    const res = await this.repo.update({ id, orgId, revokedAt: IsNull() }, { revokedAt: new Date() });
    if (res.affected === 0) {
      // affected===0 means either "no such row under this org" (404) or "row
      // exists but was already revoked" (idempotent no-op) — distinguish so a
      // re-revoke does not falsely 404 a key that still exists.
      const existing = await this.repo.findOne({ where: { id, orgId } });
      if (!existing) throw new NotFoundException('api key not found');
      // Already revoked — no-op; original revoked_at is left untouched.
    }
    // Harmless/idempotent to evict on the no-op path too.
    this.evictFromVerifyCache(id);
  }

  /**
   * Revoke an admin-scoped API key by ID.
   *
   * Scope-safety: only keys with scope='admin' can be revoked by this method.
   * An attempt to revoke an org-scoped key will result in a 404 because the
   * active-admin lock predicate includes scope='admin'.
   *
   * Semantics:
   *   - Key not found (or wrong scope) → NotFoundException (404)
   *   - Key already revoked → idempotent, resolves without error (200);
   *     the original revoked_at timestamp is NOT overwritten (forensic stability).
   *   - Target is the only active admin key → ConflictException (409)
   *
   * Concurrency (TOCTOU) safety (AUTH-11):
   *   A naïve count-then-update approach is racy: two concurrent revocations
   *   of the last two keys would both read count=2, both proceed, and leave zero
   *   active admins. This method instead uses a single pessimistic-write
   *   transaction (SELECT ... FOR UPDATE) that serializes ALL concurrent
   *   admin-key revocations:
   *
   *   - Step 1 issues `SELECT * FROM api_keys WHERE scope='admin' AND
   *     revoked_at IS NULL FOR UPDATE`. Every other revokeAdminKey call that
   *     reaches this point will BLOCK until the current transaction commits or
   *     rolls back. The lock covers the full active-admin row-set, so no
   *     concurrent write can sneak a revocation past the guard.
   *
   *   - Step 2 inspects the locked snapshot to find the target and to count
   *     active admins. If the target is not in the active set it either does
   *     not exist (404) or is already revoked (idempotent no-op). If it is the
   *     only active key (count ≤ 1) we abort with 409 — the lock is released
   *     when the transaction rolls back.
   *
   *   Race scenario 1 — two concurrent revokes of the last two keys:
   *     T1 locks {A, B}, sees length=2, revokes A, commits.
   *     T2 was blocked; re-reads under its own lock → {B} (length=1) → 409.
   *     Result: exactly one key remains.
   *
   *   Race scenario 2 — two concurrent revokes of the SAME key:
   *     T1 locks {A, B}, sees target A active, revokes A, commits.
   *     T2 was blocked; re-reads → {B} (A is gone from the active set).
   *     T2 falls through to the "not active" branch → findOne scoped to admin
   *     finds A (now revoked) → idempotent no-op. revoked_at is NOT advanced.
   *
   * Isolation level: Postgres default READ COMMITTED is sufficient because the
   * FOR UPDATE lock forces T2 to see T1's committed state when it re-reads.
   * SERIALIZABLE is not required and would increase deadlock risk.
   *
   * Deadlock risk: all callers lock the same predicate in the same order
   * (scope='admin', revoked_at IS NULL), so there is no circular wait. A
   * deadlock between revokeAdminKey and any other write path (e.g. issue) is
   * not possible because issue never acquires a row-level lock.
   *
   * Audit: logs actor key id and target key id/prefix; never logs plaintext or
   * hash (AUTH-5).
   */
  async revokeAdminKey(id: string, actorKeyId?: string): Promise<void> {
    await this.repo.manager.transaction(async (manager) => {
      // ── Step 1: Lock the full active-admin row-set ──────────────────────────
      // This SELECT ... FOR UPDATE is the serialization point. Every concurrent
      // revokeAdminKey call blocks here until this transaction commits or rolls
      // back, then re-reads the authoritative snapshot. No concurrent revocation
      // can alter the active count between this read and the update below.
      const activeAdmins = await manager.find(ApiKey, {
        where: { scope: 'admin', revokedAt: IsNull() },
        lock: { mode: 'pessimistic_write' },
      });

      const targetActive = activeAdmins.find((k) => k.id === id);

      if (!targetActive) {
        // Target is not in the active set: either unknown/wrong-scope (404)
        // or already revoked (idempotent no-op — do NOT advance revoked_at).
        const existing = await manager.findOne(ApiKey, { where: { id, scope: 'admin' } });
        if (!existing) {
          throw new NotFoundException('api key not found');
        }
        // Already revoked — preserve the original revoked_at timestamp.
        const actor = actorKeyId ?? 'unknown';
        this.log.log(`api-key revoke (already-revoked, no-op): id=${id} scope=admin prefix=${existing.keyPrefix} name="${existing.name}" actor=${actor}`);
        return;
      }

      // ── Step 2: Guard the last active admin key ─────────────────────────────
      // activeAdmins is the locked snapshot; its length is authoritative.
      if (activeAdmins.length <= 1) {
        throw new ConflictException('cannot revoke the last active admin key');
      }

      // ── Step 3: Revoke ───────────────────────────────────────────────────────
      await manager.update(ApiKey, { id, scope: 'admin' }, { revokedAt: new Date() });
      const actor = actorKeyId ?? 'unknown';
      // Audit: log target key id and prefix — never plaintext or hash (AUTH-5)
      this.log.log(`api-key revoked: id=${id} scope=admin prefix=${targetActive.keyPrefix} name="${targetActive.name}" actor=${actor}`);
    });
    // Evicted only after the transaction above has committed — evicting inside
    // the callback would drop the cache entry even if the transaction later
    // rolled back (e.g. the last-active-admin guard threw after the eviction).
    this.evictFromVerifyCache(id);
  }

  /**
   * Paginated list of API keys by scope.
   *
   * Keyset-paginated on (createdAt DESC, id DESC) — mirrors the established
   * (createdAt, id) tuple-comparison pattern in
   * billing-export.service.ts#listAll. `createdAt` alone is not unique: an
   * ORDER BY createdAt DESC with a plain `createdAt < cursor` predicate (the
   * old scheme) silently drops rows that share a createdAt with the boundary
   * row whenever they straddle a page (apikeyservic-1-2). Adding `id` as a
   * tiebreaker via the Postgres row-value comparison `(createdAt, id) <
   * (:cAt, :cId)` makes the ordering total, so no row can fall on both sides
   * of a page boundary.
   *
   * Cursor is an opaque base64url encoding of `{ createdAt: ISO, id: uuid }`
   * (shared codec: opaque-cursor.helper.ts, TOKSVC-QUAL-008). Callers pass
   * `cursor` as the `nextCursor` value from the previous page; omit it for
   * the first page. Response shape: `{ items, nextCursor }` — nextCursor is
   * null when there are no further pages (AUTH-7).
   */
  async listByScope(scope: 'admin' | 'org', opts?: { limit?: number; cursor?: string }): Promise<PageResult<ApiKey>> {
    const rawLimit = opts?.limit ?? DEFAULT_PAGE_SIZE;
    const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : DEFAULT_PAGE_SIZE, 1), 200);
    const qb = this.repo.createQueryBuilder('k').where('k.scope = :scope', { scope });
    if (opts?.cursor) {
      const decoded = decodeCursor<ApiKeyListCursorPayload>(opts.cursor);
      const createdAtValid = !!decoded && typeof decoded.createdAt === 'string' && Number.isFinite(Date.parse(decoded.createdAt));
      const idValid = !!decoded && typeof decoded.id === 'string' && UUID_RE.test(decoded.id);
      if (!decoded || !createdAtValid || !idValid) {
        throw new BadRequestException('invalid cursor');
      }
      qb.andWhere('(k.createdAt, k.id) < (:cAt, :cId)', { cAt: new Date(decoded.createdAt), cId: decoded.id });
    }
    qb.orderBy('k.createdAt', 'DESC')
      .addOrderBy('k.id', 'DESC')
      .take(limit + 1);
    const rows = await qb.getMany();
    const hasNext = rows.length > limit;
    const items = hasNext ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasNext && last ? encodeCursor<ApiKeyListCursorPayload>({ createdAt: last.createdAt.toISOString(), id: last.id }) : null;
    return { items, nextCursor };
  }

  async listByOrgId(orgId: string): Promise<ApiKey[]> {
    return this.repo.find({
      where: { scope: 'org', orgId },
      order: { createdAt: 'DESC' },
    });
  }

  async verify(plaintext: string): Promise<ApiKey | null> {
    const digest = digestApiKey(plaintext);
    const cached = this.verifyCache.get(digest);
    if (cached) {
      const notExpired = !cached.record.expiresAt || cached.record.expiresAt.getTime() > Date.now();
      if (cached.expiresAt > Date.now() && notExpired) {
        return cached.record;
      }
      // Expired — fall through to a full re-verify rather than trusting stale state.
      this.evictDigestFromVerifyCache(digest);
    }

    const record = await this.findByKey(plaintext, digest);
    if (!record) return null;
    if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) {
      return null;
    }
    // Throttle window for lastUsedAt updates — per-request precision is not needed
    // for an audit/diagnostic timestamp. Only write if the stored value is older
    // than LAST_USED_MIN_GAP_MS to avoid per-request hot-row churn on the api_keys
    // table when a high-throughput org uses a single key.
    const LAST_USED_MIN_GAP_MS = 5 * 60_000; // 5 minutes
    const stale = record.lastUsedAt == null || Date.now() - record.lastUsedAt.getTime() > LAST_USED_MIN_GAP_MS;
    if (stale || record.keyDigest == null) {
      // Prefer SECURITY DEFINER auth_touch_api_key_use so pre-auth touch works under RLS.
      const touchPromise =
        this.repo.manager && typeof this.repo.manager.query === 'function'
          ? this.repo.manager
              .query(`SELECT auth_touch_api_key_use($1::uuid, $2::text)`, [record.id, digest])
              .catch(() => this.repo.update({ id: record.id }, { lastUsedAt: new Date(), keyDigest: digest }))
          : this.repo.update({ id: record.id }, { lastUsedAt: new Date(), keyDigest: digest });
      touchPromise.catch((err: unknown) => {
        this.log.debug(`lastUsedAt update failed for key ${record.id}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    this.cacheVerifiedKey(digest, record);
    return record;
  }

  /**
   * A wrong key costs a lookup and nothing more, whether or not one with its prefix
   * exists. Only a key that has not been used since its digest is stored needs bcrypt, and
   * only once; there a guess costs a comparison too, if its prefix is right. (token-svc-002-01)
   *
   * Under PostgreSQL RLS, `api_keys` is restricted to admin/subtree sessions, so pre-auth
   * lookups go through the tightly-scoped SECURITY DEFINER function `auth_lookup_active_api_keys`.
   */
  private async findByKey(plaintext: string, digest: string): Promise<ApiKey | null> {
    const prefix = splitApiKey(plaintext);
    if (this.repo.manager && typeof this.repo.manager.query === 'function') {
      try {
        const rows = (await this.repo.manager.query(
          `SELECT * FROM auth_lookup_active_api_keys($1::text, $2::text)`,
          [digest, prefix],
        )) as Array<Record<string, unknown>> | undefined;
        if (Array.isArray(rows)) {
          for (const r of rows) {
            const candidate = mapRawApiKeyRow(r);
            if (candidate.keyDigest === digest) return candidate;
          }
          for (const r of rows) {
            const candidate = mapRawApiKeyRow(r);
            if (candidate.keyDigest == null && (await bcrypt.compare(plaintext, candidate.keyHash))) {
              return candidate;
            }
          }
          return null;
        }
      } catch (err) {
        // Only a database without the RLS migration has no such function. Anything else, such as a
        // missing right, must not look like a wrong key.
        if ((err as { code?: unknown } | null)?.code !== PG_UNDEFINED_FUNCTION) throw err;
      }
    }

    const known = await this.repo.findOne({ where: { keyDigest: digest, revokedAt: IsNull() } });
    if (known) return known;
    const older = await this.repo.find({ where: { keyPrefix: prefix, keyDigest: IsNull(), revokedAt: IsNull() } });
    for (const candidate of older) {
      if (await bcrypt.compare(plaintext, candidate.keyHash)) return candidate;
    }
    return null;
  }

  /** Insert a freshly verified key into the cache, bounding size and keeping the id→digest index in sync. */
  private cacheVerifiedKey(digest: string, record: ApiKey): void {
    if (this.verifyCache.size >= this.verifyCacheMaxEntries) {
      // Bound the cache: evict the oldest entry (Map preserves insertion order).
      const oldestDigest = this.verifyCache.keys().next().value;
      if (oldestDigest != null) this.evictDigestFromVerifyCache(oldestDigest);
    }
    this.verifyCache.set(digest, { record, expiresAt: Date.now() + this.verifyCacheTtlMs });
    this.verifyCacheIndexById.set(record.id, digest);
  }

  /** Evict a cache entry by its digest key, keeping the id→digest index in sync. */
  private evictDigestFromVerifyCache(digest: string): void {
    const entry = this.verifyCache.get(digest);
    this.verifyCache.delete(digest);
    if (entry && this.verifyCacheIndexById.get(entry.record.id) === digest) {
      this.verifyCacheIndexById.delete(entry.record.id);
    }
  }

  /** Evict the cache entry (if any) for a revoked key id. Never needs — or stores — the plaintext. */
  private evictFromVerifyCache(id: string): void {
    const digest = this.verifyCacheIndexById.get(id);
    if (digest != null) {
      this.verifyCache.delete(digest);
      this.verifyCacheIndexById.delete(id);
    }
  }
}

function mapRawApiKeyRow(r: Record<string, unknown>): ApiKey {
  const k = new ApiKey();
  k.id = String(r.id);
  k.orgId = r.org_id == null ? null : String(r.org_id);
  k.name = String(r.name);
  k.keyPrefix = String(r.key_prefix);
  k.keyHash = String(r.key_hash);
  k.keyDigest = r.key_digest == null ? null : String(r.key_digest);
  k.scope = r.scope as 'org' | 'admin';
  k.keyClass = (r.key_class ?? (k.scope === 'admin' ? 'platform_ops' : 'org_runtime')) as ApiKey['keyClass'];
  k.scopeMode = (r.scope_mode ?? (k.scope === 'admin' ? 'platform' : 'single_org')) as ApiKey['scopeMode'];
  k.permissions = Array.isArray(r.permissions) ? (r.permissions as string[]) : [];
  k.expiresAt = r.expires_at ? new Date(String(r.expires_at)) : null;
  k.mcpRole = (r.mcp_role ?? null) as ApiKey['mcpRole'];
  k.mcpScopes = Array.isArray(r.mcp_scopes) ? (r.mcp_scopes as string[]) : null;
  k.lastUsedAt = r.last_used_at ? new Date(String(r.last_used_at)) : null;
  k.revokedAt = r.revoked_at ? new Date(String(r.revoked_at)) : null;
  k.createdAt = new Date(String(r.created_at));
  k.updatedAt = new Date(String(r.updated_at));
  return k;
}
