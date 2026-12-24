import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { AppDataSource } from '../data-source.js';
import { runMigrations } from './runMigrations.js';

/** `npm run migration:run` */
const log = new Logger('Migrations');

try {
  await AppDataSource.initialize();
  const count = await runMigrations(AppDataSource);
  log.log(count === 0 ? 'The database is up to date.' : `${count} migration(s) have run.`);
} catch (err) {
  log.error('Migrations failed. Those that finished are kept.', err instanceof Error ? err.stack : err);
  process.exitCode = 1;
} finally {
  if (AppDataSource.isInitialized) await AppDataSource.destroy();
}
