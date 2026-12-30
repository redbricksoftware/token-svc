/**
 * Jest setupFile: runs in the worker process before any test module is loaded.
 * Reads the container connection info written by globalSetup and injects it into
 * process.env so that ConfigModule.forRoot({ validate }) sees valid values when
 * AppModule is first imported.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyTestEnvDefaults } from '../test-env.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const CONTAINERS_FILE = path.join(moduleDir, '.containers.json');

if (fs.existsSync(CONTAINERS_FILE)) {
  const { databaseUrl, migrationDatabaseUrl, superuserUrl, redisUrl } = JSON.parse(fs.readFileSync(CONTAINERS_FILE, 'utf8')) as {
    databaseUrl: string;
    migrationDatabaseUrl?: string;
    superuserUrl: string;
    redisUrl: string;
  };
  process.env.DATABASE_URL = databaseUrl;
  if (migrationDatabaseUrl) process.env.DATABASE_MIGRATION_URL = migrationDatabaseUrl;
  process.env.TEST_SUPERUSER_URL = superuserUrl; // only to prepare what an operator prepares
  process.env.REDIS_URL = redisUrl;
}

// Apply shared test-env defaults (CURSOR_SIGNING_SECRET, PUBLIC_BASE_URL,
// NODE_ENV=test, WEBHOOK_URL_POLICY_RELAXED=true, etc.) before
// ConfigModule.forRoot({ validate }) runs.
applyTestEnvDefaults();
// Only the values that DIFFER from the shared defaults are overridden here —
// NODE_ENV and WEBHOOK_URL_POLICY_RELAXED already match applyTestEnvDefaults().
// E2E uses its own bootstrap key + JWT key so the e2e tier is isolated from int.
// MinLength(32) enforced by env validation (token-svc-04-F5); value must be >= 32 chars.
process.env.ADMIN_BOOTSTRAP_KEY = 'tok_admin_e2e_bootstrap_key_32ch!';
// Renamed from JWT_SIGNING_KEY (2026-06-04 token-svc-12) — LOW token-svc-03-F5.
process.env.EXPORT_URL_SIGNING_KEY = 'test-only-e2e-export-url-key-32chars';
