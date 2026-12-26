import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const CONTAINERS_FILE = path.join(moduleDir, '.containers.json');
const PROJECT_ROOT = path.join(moduleDir, '..', '..');

export default async function globalSetup() {
  const [pg, redis] = await Promise.all([new PostgreSqlContainer('postgres:15').start(), new RedisContainer('redis:7').start()]);

  const ownerUri = pg.getConnectionUri();
  // Create the dedicated non-superuser, NOBYPASSRLS runtime role before running migrations
  // so migration 1700000000013 grants least-privilege access to token_svc_app.
  const { Client } = await import('pg');
  const pgClient = new Client({ connectionString: ownerUri });
  await pgClient.connect();
  try {
    await pgClient.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'token_svc_app') THEN
          CREATE ROLE token_svc_app LOGIN PASSWORD 'token_svc_app_test'
            NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
      END
      $$;
    `);
  } finally {
    await pgClient.end();
  }

  // Run migrations by shelling out to the typeorm ESM CLI as the owner role.
  execFileSync(path.join(PROJECT_ROOT, 'node_modules', '.bin', 'typeorm-ts-node-esm'), ['migration:run', '-d', 'src/data-source.ts'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, DATABASE_URL: ownerUri, DATABASE_MIGRATION_URL: ownerUri },
    stdio: 'inherit',
  });

  const appUrl = new URL(ownerUri);
  appUrl.username = 'token_svc_app';
  appUrl.password = 'token_svc_app_test';

  // Stash container handles on global so teardown can stop them
  (global as Record<string, unknown>).__PG_CONTAINER__ = pg;
  (global as Record<string, unknown>).__REDIS_CONTAINER__ = redis;

  // Write connection info to a file so setupFiles can read it in the worker process
  fs.writeFileSync(
    CONTAINERS_FILE,
    JSON.stringify({
      databaseUrl: appUrl.toString(),
      migrationDatabaseUrl: ownerUri,
      redisUrl: redis.getConnectionUrl(),
    }),
  );
}
