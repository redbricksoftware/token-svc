import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { bindOwnerPolicies } from '../src/db/rls/owner-policies.js';

/** The program itself, as it is deployed: what it prints when it cannot start (token-svc-931-01). */
describe('a start that fails', () => {
  let out: string;
  beforeAll(() => {
    // Built from what is here now, below the package so that its modules and "type" are found.
    mkdirSync('dist', { recursive: true });
    out = mkdtempSync(join(process.cwd(), 'dist', 'start-e2e-'));
    execFileSync(join('node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.build.json', '--outDir', out, '--incremental', 'false', '--tsBuildInfoFile', 'null', '--declaration', 'false'], { stdio: 'inherit' });
  });
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  const start = (env: NodeJS.ProcessEnv, args = [join(out, 'main.js')]) =>
    new Promise<{ code: number | null; text: string }>((resolve) => {
      const child = spawn(process.execPath, args, { cwd: out, env: { ...process.env, NODE_OPTIONS: '', PORT: '59999', HOST: '127.0.0.1', ...env } });
      let text = '';
      child.stdout.on('data', (d: Buffer) => (text += d.toString()));
      child.stderr.on('data', (d: Buffer) => (text += d.toString()));
      const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, text });
      });
    });

  it('does not print the password of a REDIS_URL that is no URL', async () => {
    const { code, text } = await start({ REDIS_URL: 'redis://:HIDE-1@127.0.0.1:notaport' });
    expect(code).toBe(1);
    expect(text).toContain('ERR_INVALID_URL');
    expect(text).not.toContain('HIDE');
  });

  it.each([
    ['uncaughtException', 'setTimeout(() => { throw error; })'],
    ['unhandledRejection', 'Promise.reject(error)'],
  ])('is told by the last guard too, without the values: %s', async (name, fail) => {
    const run = (error: string) => start({}, ['--input-type=module', '-e', `import { installProcessGuards } from './process-guards.js'; installProcessGuards(); let error; ${error}; ${fail}; setTimeout(() => {}, 5000);`]);
    const url = await run(`try { new URL('redis://:HIDE-3@h:x'); } catch (e) { error = e; }`);
    const query = await run(`error = Object.assign(new Error('invalid input syntax for type uuid: "HIDE-4"'), { severity: 'ERROR', code: '22P02', where: 'unnamed portal parameter $1 = \\'HIDE-5\\'' })`);
    expect([url.code, query.code]).toEqual([1, 1]);
    expect(url.text).toContain(name);
    expect(url.text).toContain('ERR_INVALID_URL');
    expect(query.text).toContain('22P02');
    expect(url.text + query.text).not.toContain('HIDE');
  });

  describe('because the first admin key cannot be saved', () => {
    const url = new URL(process.env.TEST_SUPERUSER_URL!);
    url.pathname = '/postgres'; // beside the database of the other suites
    const db = new DataSource({ type: 'postgres', url: url.href });
    beforeAll(async () => {
      await db.initialize();
      await db.query(`CREATE TABLE "api_keys" ("scope" text, "revoked_at" timestamptz)`);
    });
    afterAll(async () => {
      await db.query(`DROP TABLE "api_keys"`);
      await db.destroy();
    });

    it.each(['test', 'development'])('prints why, but not the key or its hash, with NODE_ENV %s', async (NODE_ENV) => {
      const { code, text } = await start({ NODE_ENV, DATABASE_URL: url.href, ADMIN_BOOTSTRAP_KEY: 'tok_admin_HIDE_bootstrap_key_32_chars' });
      expect(code).toBe(1);
      expect(text).toContain('42703');
      expect(text).toContain('INSERT INTO');
      for (const value of ['HIDE', '$2b$', 'PARAMETERS']) expect(text).not.toContain(value);
    });
  });

  /** Healthy probes and 401 for every key: that is what these would be without the check. */
  describe('because of the database roles', () => {
    const owner = new DataSource({ type: 'postgres', url: process.env.DATABASE_MIGRATION_URL });
    beforeAll(() => owner.initialize());
    afterAll(() => owner.destroy());

    it('names the owner that cannot see the keys, and what to do', async () => {
      await owner.query(`ALTER POLICY api_keys_owner_select ON api_keys TO token_svc_app`);
      try {
        const { code, text } = await start({});
        expect(code).toBe(1);
        expect(text).toContain('API keys cannot be looked up');
        expect(text).toContain("'token_svc_owner'");
        expect(text).toContain('npm run migration:run:prod');
      } finally {
        await bindOwnerPolicies(owner);
      }
    });

    it.each(['legacy_full', 'disabled'])('names the right that the runtime role lacks, with BOOTSTRAP_KEY_MODE %s', async (BOOTSTRAP_KEY_MODE) => {
      await owner.query(`REVOKE SELECT, INSERT ON api_keys FROM token_svc_app`);
      try {
        const { code, text } = await start({ BOOTSTRAP_KEY_MODE });
        expect(code).toBe(1);
        expect(text).toContain('lacks a right that the service needs: permission denied for table api_keys');
      } finally {
        await owner.query(`GRANT SELECT, INSERT ON api_keys TO token_svc_app`);
      }
    });
  });
});
