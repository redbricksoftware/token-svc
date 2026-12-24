import { DataSource } from 'typeorm';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { CreditPricing } from './credit-pricing.entity.js';
import { TierCreditRate } from './tier-credit-rate.entity.js';
import { TierKeyENUM } from '@redbricksoftware/token-svc-shared-dto/enums/tierKey.enum';
import { TierCreditRateStatusENUM } from './tier-credit-rate.entity.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

let infra: { databaseUrl: string; redisUrl: string };
let ds: DataSource;

beforeAll(async () => {
  infra = await acquireIntInfra();
  ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
  await ds.initialize();
  await ds.runMigrations();
}, 120_000);

afterAll(async () => {
  await ds?.destroy();
});

it('creates credit_pricing and round-trips a peg row', async () => {
  const repo = ds.getRepository(CreditPricing);
  const saved = await repo.save(repo.create({ creditValueMicroCents: 990000n, effectiveFrom: new Date('2026-07-05'), createdBy: 'seed' }));
  const found = await repo.findOneByOrFail({ id: saved.id });
  expect(found.creditValueMicroCents).toBe(990000n);
});

it('creates tier_credit_rates and enforces the four rates + status enum', async () => {
  const repo = ds.getRepository(TierCreditRate);
  const saved = await repo.save(
    repo.create({
      tierKey: TierKeyENUM.DEEP,
      version: '1.0',
      status: TierCreditRateStatusENUM.DRAFT,
      provider: 'anthropic',
      modelSlug: 'claude-opus-5-6',
      inPerCredit: 440,
      outPerCredit: 88,
      cacheReadPerCredit: 4400,
      cacheWritePerCredit: 352,
      marginTargetBps: 15000,
      marginFloorBps: 12000,
    }),
  );
  const found = await repo.findOneByOrFail({ id: saved.id });
  expect(found.inPerCredit).toBe(440);
  expect(found.status).toBe(TierCreditRateStatusENUM.DRAFT);
});
