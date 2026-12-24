import { DataSource } from 'typeorm';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { CreditAlertState } from './credit-alert-state.entity.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

let infra: { databaseUrl: string; redisUrl: string };
let ds: DataSource;

beforeAll(async () => {
  infra = await acquireIntInfra();
  ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
  await ds.initialize();
  await ds.runMigrations();
}, 180_000);

afterAll(async () => {
  await ds?.destroy();
});

it('round-trips a fired credit_alert_state row', async () => {
  const orgRepo = ds.getRepository(Organization);
  const org = await orgRepo.save(orgRepo.create({ name: 'Alertco', currency: 'USD' }));
  const repo = ds.getRepository(CreditAlertState);
  const saved = await repo.save(
    repo.create({
      orgId: org.id,
      periodKey: '2026-07',
      thresholdKind: 'PCT_80',
    }),
  );
  const found = await repo.findOneByOrFail({ orgId: org.id, periodKey: '2026-07', thresholdKind: 'PCT_80' });
  expect(found.orgId).toBe(org.id);
  expect(found.periodKey).toBe('2026-07');
  expect(found.thresholdKind).toBe('PCT_80');
  expect(found.firedAt).toBeInstanceOf(Date);
  expect(found.deliveredAt).toBeNull();
  expect(saved.orgId).toBe(org.id);
});

it('dedups: first INSERT … ON CONFLICT DO NOTHING RETURNING 1 yields a row; the duplicate yields []', async () => {
  const orgRepo = ds.getRepository(Organization);
  const org = await orgRepo.save(orgRepo.create({ name: 'Dedupco', currency: 'USD' }));

  const first: Array<{ '?column?': number }> = await ds.query(
    `INSERT INTO credit_alert_state (org_id, period_key, threshold_kind)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, period_key, threshold_kind) DO NOTHING
     RETURNING 1`,
    [org.id, '2026-07', 'PCT_80'],
  );
  expect(first).toHaveLength(1);

  const duplicate: Array<{ '?column?': number }> = await ds.query(
    `INSERT INTO credit_alert_state (org_id, period_key, threshold_kind)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, period_key, threshold_kind) DO NOTHING
     RETURNING 1`,
    [org.id, '2026-07', 'PCT_80'],
  );
  expect(duplicate).toEqual([]);
});

it('lets a delivery service stamp delivered_at on an already-fired row', async () => {
  const orgRepo = ds.getRepository(Organization);
  const org = await orgRepo.save(orgRepo.create({ name: 'Deliverco', currency: 'USD' }));
  const repo = ds.getRepository(CreditAlertState);
  const saved = await repo.save(
    repo.create({
      orgId: org.id,
      periodKey: '2026-08',
      thresholdKind: 'CUTOFF',
    }),
  );
  expect(saved.deliveredAt).toBeNull();

  saved.deliveredAt = new Date();
  await repo.save(saved);

  const found = await repo.findOneByOrFail({ orgId: org.id, periodKey: '2026-08', thresholdKind: 'CUTOFF' });
  expect(found.deliveredAt).toBeInstanceOf(Date);
});
