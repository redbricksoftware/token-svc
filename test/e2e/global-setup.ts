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

  // Run migrations by shelling out to the typeorm ESM CLI rather than importing
  // the migration TS modules here: jest globalSetup is loaded as native ESM
  // (no jest resolver / moduleNameMapper), so it cannot import `src/migrations`
  // from source. The CLI runs ts-node-esm in its own process and reads
  // DATABASE_URL (data-source.ts sets migrationsTransactionMode:'each').
  execFileSync(path.join(PROJECT_ROOT, 'node_modules', '.bin', 'typeorm-ts-node-esm'), ['migration:run', '-d', 'src/data-source.ts'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, DATABASE_URL: pg.getConnectionUri() },
    stdio: 'inherit',
  });

  // Stash container handles on global so teardown can stop them
  (global as Record<string, unknown>).__PG_CONTAINER__ = pg;
  (global as Record<string, unknown>).__REDIS_CONTAINER__ = redis;

  // Write connection info to a file so setupFiles can read it in the worker process
  fs.writeFileSync(
    CONTAINERS_FILE,
    JSON.stringify({
      databaseUrl: pg.getConnectionUri(),
      redisUrl: redis.getConnectionUrl(),
    }),
  );
}
