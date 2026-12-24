import { DataSource, type MigrationInterface, type QueryRunner } from 'typeorm';
import { acquireIntInfra } from '../../test/helpers/intInfra.js';
import { AppDataSource } from '../data-source.js';
import { runMigrations } from './runMigrations.js';

jest.setTimeout(60_000);

class OneRowPerName1790000000000 implements MigrationInterface {
  name = 'OneRowPerName1790000000000';
  transaction = false as const;
  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS things_name_uq ON things (name)`);
  }
  async down(): Promise<void> {}
}

class BusyTable1790000000001 implements MigrationInterface {
  name = 'BusyTable1790000000001';
  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE busy ADD COLUMN extra text`);
  }
  async down(): Promise<void> {}
}

describe('the migration step (int) (token-svc-013-01)', () => {
  let ds: DataSource;
  beforeAll(async () => {
    const { databaseUrl } = await acquireIntInfra({ migrate: false });
    // The connection settings of the real one, which the command uses.
    ds = new DataSource({ ...AppDataSource.options, type: 'postgres', url: databaseUrl, entities: [], migrations: [OneRowPerName1790000000000] } as ConstructorParameters<typeof DataSource>[0]);
    await ds.initialize();
  });
  afterAll(() => ds?.destroy());

  it('has no limit on the time of a statement', async () => {
    expect(await ds.query(`SHOW statement_timeout`)).toEqual([{ statement_timeout: '0' }]);
  });

  it('gives up a table that a long query reads, so that the queries behind it go on, and runs the next time (token-svc-926-01)', async () => {
    await ds.query(`CREATE TABLE busy (name text)`);
    const step = new DataSource({ ...ds.options, migrations: [BusyTable1790000000001] });
    await step.initialize();
    const reader = ds.createQueryRunner();
    try {
      await reader.startTransaction();
      await reader.query(`SELECT * FROM busy`);
      const refused = expect(runMigrations(step)).rejects.toThrow(/lock timeout/);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const asked = Date.now();
      await ds.query(`SELECT * FROM busy`);
      expect(Date.now() - asked).toBeLessThan(15_000);
      await refused;
      await reader.commitTransaction();
      expect(await runMigrations(step)).toBe(1);
    } finally {
      if (reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await step.destroy();
    }
  });

  it('does not record a migration whose index build failed, but stops and names the index', async () => {
    await ds.query(`CREATE TABLE things (name text)`);
    await ds.query(`INSERT INTO things VALUES ('a'), ('a')`);
    await expect(runMigrations(ds)).rejects.toThrow(/could not create unique index/);
    await expect(runMigrations(ds)).rejects.toThrow(/Nothing has run.*things_name_uq/);

    await ds.query(`DELETE FROM things`);
    await ds.query(`DROP INDEX CONCURRENTLY things_name_uq`);
    expect(await runMigrations(ds)).toBe(1);
    expect(await runMigrations(ds)).toBe(0);
  });
});
