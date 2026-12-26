import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DataSource } from 'typeorm';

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
    const url = new URL(process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL!);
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
});
