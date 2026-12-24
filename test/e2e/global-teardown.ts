import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const CONTAINERS_FILE = path.join(moduleDir, '.containers.json');

export default async function globalTeardown() {
  const pg = (global as Record<string, unknown>).__PG_CONTAINER__ as { stop: () => Promise<void> } | undefined;
  const redis = (global as Record<string, unknown>).__REDIS_CONTAINER__ as { stop: () => Promise<void> } | undefined;

  await Promise.all([pg?.stop(), redis?.stop()]);

  if (fs.existsSync(CONTAINERS_FILE)) {
    fs.unlinkSync(CONTAINERS_FILE);
  }
}
