import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

// Node itself loads this file, not Jest, so the path must name the file as it is.
const { createPlainRoles, grantPlainRoles, OWNER, RUNTIME, urlAs } = (await import(new URL('../helpers/plainRoles.ts', import.meta.url).href)) as typeof import('../helpers/plainRoles.js');

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const CONTAINERS_FILE = path.join(moduleDir, '.containers.json');
const PROJECT_ROOT = path.join(moduleDir, '..', '..');

export default async function globalSetup() {
  const [pg, redis] = await Promise.all([new PostgreSqlContainer('postgres:15').start(), new RedisContainer('redis:7').start()]);

  const superuserUri = pg.getConnectionUri();
  // Both roles exist before the migrations, so that 1700000000013 grants the runtime role its access.
  const superuser = new Client({ connectionString: superuserUri });
  await superuser.connect();
  try {
    await createPlainRoles(superuser);
    await grantPlainRoles(superuser);
  } finally {
    await superuser.end();
  }
  const ownerUri = urlAs(superuserUri, OWNER);

  // Run migrations by shelling out to the typeorm ESM CLI as the owner role.
  execFileSync(path.join(PROJECT_ROOT, 'node_modules', '.bin', 'typeorm-ts-node-esm'), ['migration:run', '-d', 'src/data-source.ts'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, DATABASE_URL: ownerUri, DATABASE_MIGRATION_URL: ownerUri },
    stdio: 'inherit',
  });

  // Stash container handles on global so teardown can stop them
  (global as Record<string, unknown>).__PG_CONTAINER__ = pg;
  (global as Record<string, unknown>).__REDIS_CONTAINER__ = redis;

  // Write connection info to a file so setupFiles can read it in the worker process
  fs.writeFileSync(
    CONTAINERS_FILE,
    JSON.stringify({
      databaseUrl: urlAs(superuserUri, RUNTIME),
      superuserUrl: superuserUri,
      migrationDatabaseUrl: ownerUri,
      redisUrl: redis.getConnectionUrl(),
    }),
  );
}
