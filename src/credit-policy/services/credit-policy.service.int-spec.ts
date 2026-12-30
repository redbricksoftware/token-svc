import { randomUUID } from 'node:crypto';
import { DataSource, type Repository } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';
import { CreditPolicyService } from './credit-policy.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';

jest.setTimeout(180_000);

let infra: { databaseUrl: string; redisUrl: string };
let ds: DataSource;
let svc: CreditPolicyService;
let orgId: string;

beforeAll(async () => {
  infra = await acquireIntInfra();
  ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
  await ds.initialize();
  await ds.runMigrations();

  svc = new CreditPolicyService(ds.getRepository(OrgCreditPolicy));
}, 120_000);

afterAll(async () => {
  await ds?.destroy();
});

beforeEach(async () => {
  // org_credit_policy.org_id FKs organizations(id) — seed a fresh org per
  // test so rows are isolated across tests.
  ({ id: orgId } = await seedOrganization(ds, { name: `credit-policy-test-${randomUUID()}` }));
});

it('getForOrg returns a PREPAID/MONTHLY default with [80,95] thresholds when no row exists', async () => {
  const p = await svc.getForOrg(orgId);
  expect(p.isDefault).toBe(true);
  expect(p.billingMode).toBe(BillingModeENUM.PREPAID);
  expect(p.thresholdPercents).toEqual([80, 95]);
  expect(p.allotmentCredits).toBe(0n);
});

it('upsert writes and getForOrg reads back (isDefault false)', async () => {
  await svc.upsert(orgId, {
    billingMode: BillingModeENUM.POSTPAID,
    billingPeriod: CreditBillingPeriodENUM.QUARTERLY,
    allotmentCredits: 10000n,
    overageCapCredits: 2000n,
    rolloverPercent: 20,
    thresholdPercents: [50, 90],
  });
  const p = await svc.getForOrg(orgId);
  expect(p.isDefault).toBe(false);
  expect(p.billingMode).toBe(BillingModeENUM.POSTPAID);
  expect(p.allotmentCredits).toBe(10000n);
  expect(p.thresholdPercents).toEqual([50, 90]);
});

it('upsert is partial (a second call merges, does not clobber unrelated fields)', async () => {
  await svc.upsert(orgId, { allotmentCredits: 5000n });
  await svc.upsert(orgId, { rolloverPercent: 10 });
  const p = await svc.getForOrg(orgId);
  expect(p.allotmentCredits).toBe(5000n);
  expect(p.rolloverPercent).toBe(10);
});
