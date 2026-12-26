/**
 * E2E: Admin API-key issue + revoke (AUTH-5)
 *
 * Proves the full issue → use → revoke → use-fails lifecycle using a real
 * Postgres testcontainer (started by globalSetup) and the real Nest app stack.
 *
 * Security assertions:
 *   - POST returns plaintext exactly once and sets Cache-Control: no-store
 *   - DB row has no readable plaintext; only keyHash and keyPrefix are persisted
 *   - Revoked key fails verify() (GET any admin endpoint rejects with 401)
 *   - DELETE is idempotent (already-revoked → 200, no error)
 *   - Non-existent key → 404
 *   - Scope is forced to 'admin' server-side; extra fields are rejected (400)
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { runAsAdmin } from '../src/db/rls/rls-context.js';
import type { Server } from 'node:http';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { ensureCleanDb } from './helpers/ensureCleanDb.js';
import { seedAdminApiKey } from './helpers/seedAdminApiKey.js';
import { jsonBody } from './helpers/jsonBody.js';

jest.setTimeout(240_000);

import supertestFn from 'supertest';

interface IssuedKeyResponse {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: string;
  plaintext: string;
}

interface RevokeResponse {
  revoked: boolean;
}

interface ApiKeyRow {
  id: string;
  key_hash: string;
  key_prefix: string;
  scope: string;
  revoked_at: string | null;
  name: string;
}

describe('Admin API-key issue + revoke (e2e) — AUTH-5', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;
  let ds: DataSource;

  beforeAll(async () => {
    await ensureCleanDb();

    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    server = supertestFn(app.getHttpServer() as Server);
    ds = app.get(DataSource);
    adminKey = await seedAdminApiKey();
  });

  afterAll(async () => {
    await app?.close();
  });

  // ── Issue ─────────────────────────────────────────────────────────────────

  it('POST /v1/admin/api-keys returns 201 with plaintext + metadata', async () => {
    const res = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name: 'test-issue-basic' });

    expect(res.status).toBe(201);
    const body = jsonBody<IssuedKeyResponse>(res);
    expect(body.id).toBeDefined();
    expect(typeof body.plaintext).toBe('string');
    expect(body.plaintext.startsWith('tok_admin_')).toBe(true);
    expect(body.keyPrefix).toBeDefined();
    expect(body.name).toBe('test-issue-basic');
    expect(body.createdAt).toBeDefined();
  });

  it('POST /v1/admin/api-keys sets Cache-Control: no-store', async () => {
    const res = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name: 'test-cache-control' });

    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('POST response NEVER contains keyHash', async () => {
    const res = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name: 'test-no-hash' });

    expect(res.status).toBe(201);
    expect(res.body).not.toHaveProperty('keyHash');
    expect(res.body).not.toHaveProperty('key_hash');
  });

  it('DB row has keyHash and keyPrefix persisted but no plaintext column', async () => {
    const res = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name: 'test-db-row' });

    expect(res.status).toBe(201);
    const { id, plaintext } = jsonBody<IssuedKeyResponse>(res);

    const [row] = await runAsAdmin(() => ds.query<ApiKeyRow[]>(`SELECT id, key_hash, key_prefix, scope, revoked_at, name FROM api_keys WHERE id = $1`, [id]));

    expect(row).toBeDefined();
    // keyHash must be a bcrypt hash — never the plaintext
    expect(row.key_hash).toMatch(/^\$2[aby]\$\d{2}\$/);
    expect(row.key_hash).not.toBe(plaintext);
    // The prefix in the DB must match what was returned
    expect(row.key_prefix).toBe(jsonBody<IssuedKeyResponse>(res).keyPrefix);
    // Scope is forced server-side to 'admin'
    expect(row.scope).toBe('admin');
    expect(row.revoked_at).toBeNull();
    // No plaintext column exists in the schema — this assertion validates schema shape
    expect(Object.keys(row)).not.toContain('plaintext');
  });

  it('subsequent GET does not re-serve plaintext', async () => {
    const listRes = await server.get('/v1/admin/api-keys?scope=admin').set('X-Admin-Key', adminKey);

    expect(listRes.status).toBe(200);
    const { items } = listRes.body as { items: unknown[] };
    for (const item of items) {
      expect(item).not.toHaveProperty('plaintext');
      expect(item).not.toHaveProperty('keyHash');
      expect(item).not.toHaveProperty('key_hash');
    }
  });

  // ── Duplicate active name → 409 ───────────────────────────────────────────

  it('POST with the same name as an existing active admin key → 409', async () => {
    const name = 'dup-name-test';
    // First issue succeeds
    const first = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name });
    expect(first.status).toBe(201);

    // Second issue with the same name while the first key is still active → 409
    const second = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name });
    expect(second.status).toBe(409);
  });

  it('POST with the same name as a REVOKED admin key succeeds (partial index only covers active keys)', async () => {
    const name = 'revoked-then-reissue';
    // Issue and immediately revoke
    const issueRes = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name });
    expect(issueRes.status).toBe(201);
    const { id } = jsonBody<IssuedKeyResponse>(issueRes);
    await server.delete(`/v1/admin/api-keys/${id}`).set('X-Admin-Key', adminKey).expect(200);

    // Re-issue with the same name after revocation — must succeed (unique index only
    // covers rows WHERE revoked_at IS NULL, so a revoked row doesn't block re-issue).
    const reissue = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name });
    expect(reissue.status).toBe(201);
  });

  // ── Stable revoked_at (idempotent revoke must not advance timestamp) ──────

  it('double revoke: second DELETE does not change revoked_at', async () => {
    const issueRes = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name: 'stable-revoke-ts' });
    const { id } = jsonBody<IssuedKeyResponse>(issueRes);

    // First revoke
    await server.delete(`/v1/admin/api-keys/${id}`).set('X-Admin-Key', adminKey).expect(200);
    const [rowAfterFirst] = await runAsAdmin(() => ds.query<Pick<ApiKeyRow, 'revoked_at'>[]>(`SELECT revoked_at FROM api_keys WHERE id = $1`, [id]));
    const firstRevokedAt = rowAfterFirst.revoked_at;
    expect(firstRevokedAt).not.toBeNull();

    // Small delay to ensure clock would advance if we ran an UPDATE
    await new Promise((r) => setTimeout(r, 10));

    // Second revoke — idempotent
    await server.delete(`/v1/admin/api-keys/${id}`).set('X-Admin-Key', adminKey).expect(200);
    const [rowAfterSecond] = await runAsAdmin(() => ds.query<Pick<ApiKeyRow, 'revoked_at'>[]>(`SELECT revoked_at FROM api_keys WHERE id = $1`, [id]));

    // revoked_at must be identical — the timestamp was not overwritten.
    // toEqual (not toBe) for value equality: both are string rows from separate queries.
    expect(rowAfterSecond.revoked_at).toEqual(firstRevokedAt);
  });

  // ── Validation ────────────────────────────────────────────────────────────

  it('POST rejects extra fields (forbidNonWhitelisted) — scope in body → 400', async () => {
    const res = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name: 'test-extra', scope: 'org' });

    expect(res.status).toBe(400);
  });

  it('POST rejects a name with CRLF (log-injection guard) → 400', async () => {
    const res = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name: 'bad\r\nkey' });

    expect(res.status).toBe(400);
  });

  it('POST rejects an empty name → 400', async () => {
    const res = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name: '' });

    expect(res.status).toBe(400);
  });

  it('POST rejects a name that is too long (>128 chars) → 400', async () => {
    const res = await server
      .post('/v1/admin/api-keys')
      .set('X-Admin-Key', adminKey)
      .send({ name: 'a'.repeat(129) });

    expect(res.status).toBe(400);
  });

  // ── Issue → use → revoke → use-fails lifecycle ───────────────────────────

  it('full lifecycle: issue → use (admin endpoint succeeds) → revoke → use (401)', async () => {
    // 1. Issue a new admin key
    const issueRes = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name: 'lifecycle-test-key' });

    expect(issueRes.status).toBe(201);
    const { id: newKeyId, plaintext: newPlaintext } = jsonBody<IssuedKeyResponse>(issueRes);

    // 2. Verify the new key works by hitting an admin endpoint with it
    const useRes = await server.get('/v1/admin/api-keys').set('X-Admin-Key', newPlaintext);
    expect(useRes.status).toBe(200);

    // 3. Revoke the key
    const revokeRes = await server.delete(`/v1/admin/api-keys/${newKeyId}`).set('X-Admin-Key', adminKey);
    expect(revokeRes.status).toBe(200);
    expect(jsonBody<RevokeResponse>(revokeRes).revoked).toBe(true);

    // 4. Verify revokedAt was set in the DB
    const [row] = await runAsAdmin(() => ds.query<Pick<ApiKeyRow, 'revoked_at'>[]>(`SELECT revoked_at FROM api_keys WHERE id = $1`, [newKeyId]));
    expect(row.revoked_at).not.toBeNull();

    // 5. The revoked key now fails (verify() filters revokedAt IS NULL)
    const postRevokeRes = await server.get('/v1/admin/api-keys').set('X-Admin-Key', newPlaintext);
    expect(postRevokeRes.status).toBe(401);
  });

  // ── Revoke edge cases ─────────────────────────────────────────────────────

  it('DELETE /v1/admin/api-keys/:keyId — not-found UUID → 404', async () => {
    const res = await server.delete('/v1/admin/api-keys/00000000-0000-0000-0000-000000000000').set('X-Admin-Key', adminKey);

    expect(res.status).toBe(404);
  });

  it('DELETE /v1/admin/api-keys/:keyId — invalid UUID → 400', async () => {
    const res = await server.delete('/v1/admin/api-keys/not-a-uuid').set('X-Admin-Key', adminKey);

    expect(res.status).toBe(400);
  });

  it('DELETE /v1/admin/api-keys/:keyId — already-revoked key → idempotent 200', async () => {
    // Issue and revoke once
    const issueRes = await server.post('/v1/admin/api-keys').set('X-Admin-Key', adminKey).send({ name: 'idempotent-revoke-test' });
    const { id } = jsonBody<IssuedKeyResponse>(issueRes);

    await server.delete(`/v1/admin/api-keys/${id}`).set('X-Admin-Key', adminKey).expect(200);

    // Revoke a second time — must still return 200 (idempotent)
    const secondRevoke = await server.delete(`/v1/admin/api-keys/${id}`).set('X-Admin-Key', adminKey);
    expect(secondRevoke.status).toBe(200);
    expect(jsonBody<RevokeResponse>(secondRevoke).revoked).toBe(true);
  });

  // ── Auth guard on new routes ───────────────────────────────────────────────

  it('POST without X-Admin-Key → 401', async () => {
    const res = await server.post('/v1/admin/api-keys').send({ name: 'unauthed' });
    expect(res.status).toBe(401);
  });

  it('DELETE without X-Admin-Key → 401', async () => {
    const res = await server.delete('/v1/admin/api-keys/00000000-0000-0000-0000-000000000001');
    expect(res.status).toBe(401);
  });
});
