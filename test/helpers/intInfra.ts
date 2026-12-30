import { Redis } from 'ioredis';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataSource } from 'typeorm';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { grantPlainRoles, OWNER, RUNTIME, urlAs } from './plainRoles.js';

export interface IntInfra {
  /** As the owner of the tables: no superuser and no BYPASSRLS, bound by the policies like everybody. */
  databaseUrl: string;
  /** As the role of the running service. */
  appDatabaseUrl: string;
  /** Only to prepare what an operator prepares. */
  superuserUrl: string;
  redisUrl: string;
}

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const CONTAINERS_FILE = path.join(moduleDir, '..', 'int', '.containers.json');

/**
 * Per-worker int-tier infra. The shared Postgres + Redis containers are booted
 * once for the whole tier in test/int/global-setup.ts; each jest worker gets its
 * OWN Postgres database (`int_w<JEST_WORKER_ID>`) and its OWN Redis logical DB
 * (index = worker id). Call from beforeAll.
 *
 * WHY a per-worker migrated *template* + clone (rather than truncating one
 * per-worker DB): the migration set SEEDS data — catalog llms/models/model_prices
 * (seed-catalog, extend-*-catalog, seed-*-catalog) plus capability backfills. Int
 * suites treat that seeded state inconsistently: catalog.service.int-spec asserts
 * the EXACT seeded row counts and never inserts catalog itself;
 * usage-aggregation.int-spec DELETEs all catalog then inserts its own; many suites
 * INSERT extra catalog rows. The old fresh-container-per-suite pattern handed every
 * suite a database in the exact post-migration state (schema + seeds, nothing
 * else). TRUNCATE-ing all tables would wipe the seeds; TRUNCATE-ing all-but-catalog
 * would leak one suite's catalog rows into the next. Cloning from a freshly
 * migrated template reproduces the post-migration state byte-for-byte on every
 * acquire — the invariant those suites depend on.
 *
 * The template (`int_tmpl_w<id>`) is migrated once per worker; every acquire drops
 * the worker DB and re-clones it from the template (a fast Postgres file copy). The
 * worker's Redis logical DB is FLUSHDB-ed so each suite starts clean — suites must
 * use FLUSHDB, never FLUSHALL, or they would wipe sibling workers' logical DBs and
 * break parallel isolation.
 *
 * Pass `{ migrate: false }` for suites that build their OWN schema from a bare
 * database (e.g. runMigrations.int-spec, which runs migrations of its own on
 * tables of its own): they get an empty `int_w<id>` (no migrations, no seeds) so
 * their own DDL does not collide with the migrated schema.
 *
 * WHY no superuser: it is above row level security, so what only works with those rights passes here
 * and fails on a managed Postgres. The template is migrated by the owner without any scope. In the
 * clone the sessions of the owner begin with the admin scope, so that suites can seed any
 * organization; a suite that tests isolation uses `appDatabaseUrl`.
 */
export async function acquireIntInfra(opts: { migrate?: boolean } = {}): Promise<IntInfra> {
  const migrate = opts.migrate ?? true;
  if (!fs.existsSync(CONTAINERS_FILE)) {
    throw new Error('[intInfra] test/int/.containers.json missing — run via `npm run test:int` (jest-int.config.cjs globalSetup boots the shared containers).');
  }
  const { databaseUrl, redisUrl } = JSON.parse(fs.readFileSync(CONTAINERS_FILE, 'utf8')) as {
    databaseUrl: string;
    redisUrl: string;
  };
  const workerId = Number(process.env.JEST_WORKER_ID ?? '1');
  const dbName = `int_w${workerId}`;
  const templateName = `int_tmpl_w${workerId}`;

  // Maintenance connection to the container's default database (never dbName or
  // templateName) so CREATE/DROP DATABASE run without self-conflict.
  const admin = new DataSource({ type: 'postgres', url: databaseUrl });
  await admin.initialize();
  try {
    // Re-create the worker DB fresh on every acquire. WITH (FORCE) (postgres 13+)
    // terminates any pool connections the prior suite left open.
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    if (migrate) {
      const templateExists = await admin.query<unknown[]>(`SELECT 1 FROM pg_database WHERE datname = $1`, [templateName]);
      if (templateExists.length === 0) {
        await admin.query(`CREATE DATABASE "${templateName}"`);
        await prepare(databaseUrl, templateName);
        // Migrate the template once. In-worker the jest resolver maps the
        // '../../src/migrations/index.js' specifier to the .ts source; transaction:
        // 'each' is required because some migrations use CREATE INDEX CONCURRENTLY.
        const tmpl = new DataSource({ type: 'postgres', url: urlAs(databaseUrl, OWNER, templateName), migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
        await tmpl.initialize();
        await tmpl.runMigrations({ transaction: 'each' });
        await tmpl.destroy();
      }
      // Clone from the pristine template (a fast Postgres file copy). The template
      // has no open connections — only this worker touches it, serially — so the
      // clone never contends.
      await admin.query(`CREATE DATABASE "${dbName}" TEMPLATE "${templateName}"`);
      await admin.query(`ALTER ROLE ${OWNER.name} IN DATABASE "${dbName}" SET app.scope = 'admin'`);
    } else {
      // Bare, empty database for suites that install their own schema.
      await admin.query(`CREATE DATABASE "${dbName}"`);
    }
    // The rights in a database do not come with a clone of it.
    await prepare(databaseUrl, dbName);
  } finally {
    await admin.destroy();
  }

  const superuserUrl = new URL(databaseUrl);
  superuserUrl.pathname = `/${dbName}`;

  const redis = new URL(redisUrl);
  redis.pathname = `/${workerId}`;
  const workerRedisUrl = redis.toString();
  // Empty the worker's Redis logical DB so each suite starts clean (matches the
  // fresh-container-per-suite guarantee of the old pattern).
  const flushClient = new Redis(workerRedisUrl, { maxRetriesPerRequest: null });
  try {
    await flushClient.flushdb();
  } finally {
    flushClient.disconnect();
  }

  return {
    databaseUrl: urlAs(databaseUrl, OWNER, dbName),
    appDatabaseUrl: urlAs(databaseUrl, RUNTIME, dbName),
    superuserUrl: superuserUrl.toString(),
    redisUrl: workerRedisUrl,
  };
}

async function prepare(superuserUrl: string, database: string): Promise<void> {
  const url = new URL(superuserUrl);
  url.pathname = `/${database}`;
  const db = new DataSource({ type: 'postgres', url: url.toString() });
  await db.initialize();
  try {
    await grantPlainRoles(db);
  } finally {
    await db.destroy();
  }
}
