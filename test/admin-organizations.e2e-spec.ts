// token-svc/test/admin-organizations.e2e-spec.ts
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { runAsAdmin } from '../src/db/rls/rls-context.js';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import type { Server } from 'node:http';
import { ensureCleanDb } from './helpers/ensureCleanDb.js';
import { seedAdminApiKey } from './helpers/seedAdminApiKey.js';
import { jsonBody } from './helpers/jsonBody.js';

jest.setTimeout(240_000);

import supertestFn from 'supertest';

interface RevokedAtRow {
  revoked_at: string | null;
}

describe('Admin org API-key revoke — IDOR (e2e)', () => {
  let app: INestApplication;
  let server: ReturnType<typeof supertestFn>;
  let adminKey: string;
  const orgA = '00000000-0000-4000-8000-0000000000a1';
  const orgB = '00000000-0000-4000-8000-0000000000b1';

  beforeAll(async () => {
    await ensureCleanDb();

    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    server = supertestFn(app.getHttpServer() as Server);

    const ds: DataSource = app.get(DataSource);
    adminKey = await seedAdminApiKey();

    await runAsAdmin(() =>
      ds.query(
        `INSERT INTO organizations (id, name, root_org_id, billing_org_id, credit_pool_org_id, is_active, created_at, updated_at)
         VALUES ($1, 'Org A', $1, $1, $1, true, now(), now()),
                ($2, 'Org B', $2, $2, $2, true, now(), now())`,
        [orgA, orgB],
      ),
    );
  });

  afterAll(async () => {
    await app?.close();
  });

  it('refuses to revoke an org A key via org B path (404), key under A stays active', async () => {
    // Issue a key under org A.
    const issued = await server.post(`/v1/admin/organizations/${orgA}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'key-a' }).expect(201);
    const keyId = jsonBody<{ id: string }>(issued).id;

    // Attempt cross-org revoke under org B → 404.
    await server.delete(`/v1/admin/organizations/${orgB}/api-keys/${keyId}`).set('X-Admin-Key', adminKey).expect(404);

    // The key under org A remains active (not revoked).
    const ds: DataSource = app.get(DataSource);
    const [row] = await runAsAdmin(() => ds.query<RevokedAtRow[]>(`SELECT revoked_at FROM api_keys WHERE id = $1`, [keyId]));
    expect(row.revoked_at).toBeNull();
  });

  it('issues a key with Cache-Control: no-store (plaintext must not be cached)', async () => {
    const issued = await server.post(`/v1/admin/organizations/${orgA}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'key-nostore' }).expect(201);
    expect(issued.headers['cache-control']).toBe('no-store');
  });

  it('revokes successfully via the owning org path', async () => {
    const issued = await server.post(`/v1/admin/organizations/${orgA}/api-keys`).set('X-Admin-Key', adminKey).send({ name: 'key-a2' }).expect(201);
    const keyId = jsonBody<{ id: string }>(issued).id;

    await server.delete(`/v1/admin/organizations/${orgA}/api-keys/${keyId}`).set('X-Admin-Key', adminKey).expect(200);

    const ds: DataSource = app.get(DataSource);
    const [row] = await runAsAdmin(() => ds.query<RevokedAtRow[]>(`SELECT revoked_at FROM api_keys WHERE id = $1`, [keyId]));
    expect(row.revoked_at).not.toBeNull();
  });
});
