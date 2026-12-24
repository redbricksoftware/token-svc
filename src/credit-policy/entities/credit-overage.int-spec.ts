import { DataSource } from 'typeorm';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { CreditPeriodClose } from '../../credit/entities/credit-period-close.entity.js';
import { CreditOverage } from './credit-overage.entity.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditOverageStatusENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditOverageStatus.enum';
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

it('round-trips a PENDING credit_overage row', async () => {
  const orgRepo = ds.getRepository(Organization);
  const org = await orgRepo.save(orgRepo.create({ name: 'Overageco', currency: 'USD' }));
  const repo = ds.getRepository(CreditOverage);
  const saved = await repo.save(
    repo.create({
      orgId: org.id,
      periodKey: '2026-07',
      periodStart: new Date('2026-07-01T00:00:00.000Z'),
      periodEnd: new Date('2026-08-01T00:00:00.000Z'),
      overageCredits: 15000n,
      billingMode: BillingModeENUM.POSTPAID,
    }),
  );
  const found = await repo.findOneByOrFail({ id: saved.id });
  expect(found.orgId).toBe(org.id);
  expect(found.periodKey).toBe('2026-07');
  expect(found.overageCredits).toBe(15000n);
  expect(found.billingMode).toBe(BillingModeENUM.POSTPAID);
  expect(found.status).toBe(CreditOverageStatusENUM.PENDING);
  expect(found.stripeInvoiceLineRef).toBeNull();
  expect(found.computedAt).toBeInstanceOf(Date);
  expect(found.createdAt).toBeInstanceOf(Date);
});

it('lets C stamp a PENDING row INVOICED with a stripe invoice line ref', async () => {
  const orgRepo = ds.getRepository(Organization);
  const org = await orgRepo.save(orgRepo.create({ name: 'Invoiceco', currency: 'USD' }));
  const repo = ds.getRepository(CreditOverage);
  const saved = await repo.save(
    repo.create({
      orgId: org.id,
      periodKey: '2026-08',
      periodStart: new Date('2026-08-01T00:00:00.000Z'),
      periodEnd: new Date('2026-09-01T00:00:00.000Z'),
      overageCredits: 500n,
      billingMode: BillingModeENUM.POSTPAID,
    }),
  );
  saved.status = CreditOverageStatusENUM.INVOICED;
  saved.stripeInvoiceLineRef = 'il_test_123';
  await repo.save(saved);
  const found = await repo.findOneByOrFail({ id: saved.id });
  expect(found.status).toBe(CreditOverageStatusENUM.INVOICED);
  expect(found.stripeInvoiceLineRef).toBe('il_test_123');
});

it('holds one row per org, period and close; a row from before closes does not count', async () => {
  const org = await ds.getRepository(Organization).save({ name: 'Dupeco', currency: 'USD' });
  const period = { orgId: org.id, periodKey: '2026-09', periodStart: new Date('2026-09-01T00:00:00.000Z'), periodEnd: new Date('2026-10-01T00:00:00.000Z'), billingMode: BillingModeENUM.POSTPAID };
  const close = await ds.getRepository(CreditPeriodClose).save(ds.getRepository(CreditPeriodClose).create(period));
  const repo = ds.getRepository(CreditOverage);
  await repo.save(repo.create({ ...period, overageCredits: 100n, closeId: null }));
  await repo.save(repo.create({ ...period, overageCredits: 200n, closeId: close.id }));
  await expect(repo.save(repo.create({ ...period, overageCredits: 300n, closeId: close.id }))).rejects.toThrow(/credit_overage_org_period_uq/);
});
