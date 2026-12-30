import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

// Node itself loads this file, not Jest, so the path must name the file as it is.
const { createPlainRoles } = (await import(new URL('../helpers/plainRoles.ts', import.meta.url).href)) as typeof import('../helpers/plainRoles.js');

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const CONTAINERS_FILE = path.join(moduleDir, '.containers.json');

export default async function globalSetup() {
  // One shared PG + Redis for the whole int tier. Migrations are NOT run here:
  // each jest worker lazily creates + migrates its own database via
  // acquireIntInfra() (globalSetup runs outside the jest resolver, but the
  // per-worker path runs inside workers where imports resolve normally).
  const [pg, redis] = await Promise.all([new PostgreSqlContainer('postgres:15').start(), new RedisContainer('redis:7').start()]);
  (global as Record<string, unknown>).__INT_PG_CONTAINER__ = pg;
  (global as Record<string, unknown>).__INT_REDIS_CONTAINER__ = redis;
  // The roles belong to the server, so they are made once and not by each worker.
  const superuser = new Client({ connectionString: pg.getConnectionUri() });
  await superuser.connect();
  try {
    await createPlainRoles(superuser);
  } finally {
    await superuser.end();
  }
  fs.writeFileSync(CONTAINERS_FILE, JSON.stringify({ databaseUrl: pg.getConnectionUri(), redisUrl: redis.getConnectionUrl() }));
}
