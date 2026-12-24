import { DataSource } from 'typeorm';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { CreditPricing } from '../entities/credit-pricing.entity.js';
import { CreditPricingService } from './credit-pricing.service.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

let infra: { databaseUrl: string; redisUrl: string };
let ds: DataSource;
let svc: CreditPricingService;

beforeAll(async () => {
  infra = await acquireIntInfra();
  ds = new DataSource({ type: 'postgres', url: infra.databaseUrl, entities: ENTITIES, migrations: MIGRATIONS, migrationsTransactionMode: 'each' });
  await ds.initialize();
  await ds.runMigrations();
  svc = new CreditPricingService(ds.getRepository(CreditPricing));
}, 120_000);

afterAll(async () => {
  await ds?.destroy();
});

it('resolveAt returns the peg effective at a timestamp; history is immutable', async () => {
  const first = await svc.setPeg(990_000n, new Date('2026-01-01'), 'seed');
  const second = await svc.setPeg(1_050_000n, new Date('2026-07-01'), 'admin');
  expect(await svc.resolveAt(new Date('2026-03-01'))).toBe(990_000n);
  expect(await svc.resolveAt(new Date('2026-08-01'))).toBe(1_050_000n);
  // boundary: exactly effectiveFrom resolves to that peg (LessThanOrEqual semantics)
  expect(await svc.resolveAt(new Date('2026-07-01'))).toBe(1_050_000n);
  expect(await svc.current()).toBe(1_050_000n);

  // append-only: two distinct rows exist, the first is untouched by the second setPeg
  const repo = ds.getRepository(CreditPricing);
  expect(await repo.count()).toBe(2);
  expect(first.id).not.toBe(second.id);
  const stillThere = await repo.findOneByOrFail({ id: first.id });
  expect(stillThere.creditValueMicroCents).toBe(990_000n);
});

it('throws when no peg is effective yet', async () => {
  await expect(svc.resolveAt(new Date('2020-01-01'))).rejects.toThrow(/no credit peg/i);
});

// The nullable lookup backs the admin GET peg endpoint's 404 — absence there
// is an expected fresh-install state, unlike the billing paths above.
it('resolveAtOrNull/currentOrNull return null instead of throwing when no peg is effective', async () => {
  expect(await svc.resolveAtOrNull(new Date('2020-01-01'))).toBeNull();
  // the first test seeded pegs effective 2026-01-01 and 2026-07-01
  expect(await svc.resolveAtOrNull(new Date('2026-03-01'))).toBe(990_000n);
  expect(await svc.currentOrNull()).toBe(1_050_000n);
});
