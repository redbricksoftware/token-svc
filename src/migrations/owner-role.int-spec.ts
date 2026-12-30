import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../test/helpers/intInfra.js';
import { MIGRATIONS } from './index.js';

jest.setTimeout(180_000);

/**
 * A managed Postgres has no superuser to give away: there the migrations run as an ordinary role that
 * owns the tables. Since migration 13 its writes, too, must satisfy the policies of row level security.
 */
describe('migrations as an owner that is not a superuser (int)', () => {
  const role = `migrator_w${process.env.JEST_WORKER_ID ?? '1'}`;
  let admin: DataSource;
  let owner: DataSource;

  beforeAll(async () => {
    const { databaseUrl } = await acquireIntInfra({ migrate: false });
    admin = new DataSource({ type: 'postgres', url: databaseUrl });
    await admin.initialize();
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'migrator_test' NOSUPERUSER NOBYPASSRLS`);
    const url = new URL(databaseUrl);
    await admin.query(`ALTER DATABASE "${url.pathname.slice(1)}" OWNER TO ${role}`);
    await admin.query(`ALTER SCHEMA public OWNER TO ${role}`);
    url.username = role;
    url.password = 'migrator_test';
    owner = new DataSource({ type: 'postgres', url: url.toString(), migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
    await owner.initialize();
  });
  afterAll(async () => {
    if (owner?.isInitialized) await owner.destroy();
    await admin.query(`REASSIGN OWNED BY ${role} TO CURRENT_USER`);
    await admin.query(`DROP OWNED BY ${role}`);
    await admin.query(`DROP ROLE ${role}`);
    await admin.destroy();
  });

  const flash = () =>
    owner.query<Array<{ input: number }>>(
      `SELECT p.input_micro_cents_per_token::int AS input FROM model_prices p JOIN models m ON m.id = p.model_id WHERE m.slug = 'gemini-3.8-flash' ORDER BY p.effective_from`,
    );
  const speech = async () => (await owner.query<Array<{ n: number }>>(`SELECT COUNT(*)::int AS n FROM models WHERE slug IN ('nova-3', 'whisper-1')`))[0].n;

  it('run, can be taken back, and run again', async () => {
    const first = MIGRATIONS.findIndex((m) => m.name === 'SpeechAndEmbeddingPrices1700000000016');
    for (let round = 0; round < 2; round++) {
      await owner.runMigrations({ transaction: 'each' });
      expect(await flash()).toEqual([{ input: 75 }, { input: 150 }]);
      expect(await speech()).toBe(2);
      if (round === 0) for (let i = MIGRATIONS.length; i > first; i--) await owner.undoLastMigration({ transaction: 'each' });
      if (round === 0) {
        expect(await flash()).toEqual([{ input: 75 }]);
        expect(await speech()).toBe(0);
      }
    }
  });
});
