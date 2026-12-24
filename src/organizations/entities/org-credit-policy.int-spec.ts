import { DataSource } from 'typeorm';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { OrgCreditPolicy } from './org-credit-policy.entity.js';
import { Organization } from './organization.entity.js';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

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

it('round-trips a policy with defaults and int[] thresholds', async () => {
  const orgRepo = ds.getRepository(Organization);
  const org = await orgRepo.save(orgRepo.create({ name: 'Acme', currency: 'USD' }));
  const repo = ds.getRepository(OrgCreditPolicy);
  const saved = await repo.save(
    repo.create({
      orgId: org.id,
      billingMode: BillingModeENUM.POSTPAID,
      billingPeriod: CreditBillingPeriodENUM.QUARTERLY,
      allotmentCredits: 10000n,
      overageCapCredits: 2000n,
      rolloverPercent: 25,
      thresholdPercents: [80, 95],
      negotiatedOverageRateMicroCents: 1200000n,
    }),
  );
  const found = await repo.findOneByOrFail({ orgId: org.id });
  expect(found.allotmentCredits).toBe(10000n);
  expect(found.thresholdPercents).toEqual([80, 95]);
  expect(found.rolloverPercent).toBe(25);
  expect(found.overageCapCredits).toBe(2000n);
  expect(saved.orgId).toBe(org.id);
});

it('applies column defaults when optional fields are omitted', async () => {
  const orgRepo = ds.getRepository(Organization);
  const org = await orgRepo.save(orgRepo.create({ name: 'Defaultco', currency: 'USD' }));
  const repo = ds.getRepository(OrgCreditPolicy);
  await repo.save(repo.create({ orgId: org.id }));
  const found = await repo.findOneByOrFail({ orgId: org.id });
  expect(found.billingMode).toBe(BillingModeENUM.PREPAID);
  expect(found.billingPeriod).toBe(CreditBillingPeriodENUM.MONTHLY);
  expect(found.allotmentCredits).toBe(0n);
  expect(found.overageCapCredits).toBeNull();
  expect(found.rolloverPercent).toBe(0);
  expect(found.thresholdPercents).toEqual([80, 95]);
  expect(found.negotiatedOverageRateMicroCents).toBeNull();
});
