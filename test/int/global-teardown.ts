import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedRedisContainer } from '@testcontainers/redis';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export default async function globalTeardown() {
  const g = global as Record<string, unknown>;
  await (g.__INT_PG_CONTAINER__ as StartedPostgreSqlContainer | undefined)?.stop();
  await (g.__INT_REDIS_CONTAINER__ as StartedRedisContainer | undefined)?.stop();
  fs.rmSync(path.join(moduleDir, '.containers.json'), { force: true });
}
