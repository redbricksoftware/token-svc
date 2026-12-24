import { randomUUID } from 'node:crypto';
import { DataSource, type Repository } from 'typeorm';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { UsageEvent } from '../../usage/entities/usage-event.entity.js';
import { CreditGrant } from '../entities/credit-grant.entity.js';
import { FlowComputeEvent } from '../entities/flow-compute-event.entity.js';
import { CreditLedgerService } from './credit-ledger.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

let infra: { databaseUrl: string; redisUrl: string };
let ds: DataSource;
let svc: CreditLedgerService;
let grantRepo: Repository<CreditGrant>;
let usageRepo: Repository<UsageEvent>;
let flowComputeRepo: Repository<FlowComputeEvent>;
let orgRepo: Repository<Organization>;
let modelId: string;
let modelPriceId: string;
let orgId: string;

beforeAll(async () => {
  infra = await acquireIntInfra();
  ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
  await ds.initialize();
  await ds.runMigrations();

  grantRepo = ds.getRepository(CreditGrant);
  usageRepo = ds.getRepository(UsageEvent);
  flowComputeRepo = ds.getRepository(FlowComputeEvent);
  orgRepo = ds.getRepository(Organization);

  svc = new CreditLedgerService(ds);

  // usage_events has the full FK chain (org + model + model_price). Reuse the
  // migration-seeded anthropic/claude-opus-5-6 model+price (same pattern as
  // usage/entities/usage-credit-columns.int-spec.ts) rather than seeding our own.
  const model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
  const modelPrice = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });
  modelId = model.id;
  modelPriceId = modelPrice.id;
}, 120_000);

afterAll(async () => {
  await ds?.destroy();
});

beforeEach(async () => {
  // credit_grants/flow_compute_events/usage_events.org_id all FK organizations(id)
  // — seed a fresh org per test so balances don't leak across tests.
  const org = await orgRepo.save(orgRepo.create({ name: `credit-ledger-test-${randomUUID()}` }));
  orgId = org.id;
});

/** Minimal valid usage_events row (full FK chain) with a caller-supplied creditsChargedMicro. */
function usageRow(creditsChargedMicro: bigint) {
  return usageRepo.create({
    orgId,
    occurredAt: new Date('2026-07-05T00:00:00.000Z'),
    name: 'agent',
    description: null,
    modelId,
    modelPriceId,
    inputTokens: 100n,
    outputTokens: 50n,
    cacheWriteTokens: 0n,
    cacheReadTokens: 0n,
    costCents: 10n,
    idempotencyKey: null,
    metadata: null,
    creditsChargedMicro,
    billable: true,
  });
}

const AT = new Date('2026-07-20T00:00:00.000Z');

it('returns an all-zero, unmetered balance for an org with no grants or usage', async () => {
  expect(await svc.periodBalance(orgId, AT)).toMatchObject({ metering: 'NONE', grantedCredits: 0n, spentMicro: 0n, heldMicro: 0n });
});

it('sums sub-credit spend exactly; the caller floors it', async () => {
  await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PLAN_ALLOTMENT, amountCredits: 100n }));
  await usageRepo.save([usageRow(400_000n), usageRow(400_000n)]);
  expect(await svc.periodBalance(orgId, AT)).toMatchObject({ grantedCredits: 100n, spentMicro: 800_000n });
  await usageRepo.save([usageRow(400_000n)]);
  expect((await svc.periodBalance(orgId, AT)).spentMicro).toBe(1_200_000n);
});

it('includes flow_compute_events in spent', async () => {
  await flowComputeRepo.save(flowComputeRepo.create({ orgId, flowRunId: randomUUID(), durationMs: 600_000n, creditsChargedMicro: 2_000_000n, occurredAt: new Date('2026-07-05T00:00:00.000Z') }));
  expect((await svc.periodBalance(orgId, AT)).spentMicro).toBe(2_000_000n);
});

it('counts a grant until it expires and not after', async () => {
  await grantRepo.save(grantRepo.create({ orgId, source: CreditGrantSourceENUM.PROMO, amountCredits: 30n, grantedAt: new Date('2026-07-01'), expiresAt: AT }));
  expect((await svc.periodBalance(orgId, new Date(AT.getTime() - 1))).grantedCredits).toBe(30n);
  expect((await svc.periodBalance(orgId, AT)).grantedCredits).toBe(0n);
});
