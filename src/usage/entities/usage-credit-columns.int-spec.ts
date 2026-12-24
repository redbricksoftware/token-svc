import { DataSource } from 'typeorm';
import { TierKeyENUM } from '@redbricksoftware/token-svc-shared-dto/enums/tierKey.enum';
import { ENTITIES } from '../../data-source.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { UsageEvent } from './usage-event.entity.js';
import { UsageRollup } from './usage-rollup.entity.js';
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

it('round-trips the new credit columns on usage_events (bigint creditsChargedMicro, tierKey, tierVersion, billable)', async () => {
  const orgRepo = ds.getRepository(Organization);
  const org = await orgRepo.save(orgRepo.create({ name: 'Credit Columns Test Org' }));

  // Seeded by ExtendAnthropicCatalog1780900000000 (part of the migration chain).
  const model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
  const modelPrice = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });

  const eventRepo = ds.getRepository(UsageEvent);
  const saved = await eventRepo.save(
    eventRepo.create({
      orgId: org.id,
      occurredAt: new Date('2026-07-05T00:00:00.000Z'),
      name: 'agent',
      description: null,
      modelId: model.id,
      modelPriceId: modelPrice.id,
      inputTokens: 1000n,
      outputTokens: 500n,
      cacheWriteTokens: 0n,
      cacheReadTokens: 0n,
      costCents: 100n,
      idempotencyKey: null,
      metadata: null,
      creditsChargedMicro: 9_318_182n,
      tierKey: TierKeyENUM.DEEP,
      tierVersion: '1.0',
      tierCreditRateId: null,
      billable: true,
      waivedReason: null,
    }),
  );

  const found = await eventRepo.findOneByOrFail({ id: saved.id });
  expect(found.creditsChargedMicro).toBe(9_318_182n);
  expect(typeof found.creditsChargedMicro).toBe('bigint');
  expect(found.tierKey).toBe(TierKeyENUM.DEEP);
  expect(found.tierVersion).toBe('1.0');
  expect(found.tierCreditRateId).toBeNull();
  expect(found.billable).toBe(true);
  expect(found.waivedReason).toBeNull();
});

// NOTE: creditsChargedMicro/billable are explicitly set here (0n/true) rather
// than omitted — the bigintTransformer maps `undefined` -> `null` on write
// (matching the pre-existing inputTokens/outputTokens/etc. convention on this
// same entity), so relying on the column's DB-level DEFAULT by omitting the
// property is not a supported pattern for transformer columns in this
// codebase; the future Task 9 write path always sets these explicitly, same
// as usage.service.ts already does for the token columns.
it('round-trips creditsChargedMicro=0/billable=true when explicitly set, and leaves tier/waiver columns null when omitted', async () => {
  const orgRepo = ds.getRepository(Organization);
  const org = await orgRepo.save(orgRepo.create({ name: 'Credit Columns Defaults Org' }));
  const model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
  const modelPrice = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });

  const eventRepo = ds.getRepository(UsageEvent);
  const saved = await eventRepo.save(
    eventRepo.create({
      orgId: org.id,
      occurredAt: new Date('2026-07-05T00:00:00.000Z'),
      name: 'agent',
      description: null,
      modelId: model.id,
      modelPriceId: modelPrice.id,
      inputTokens: 10n,
      outputTokens: 5n,
      cacheWriteTokens: 0n,
      cacheReadTokens: 0n,
      costCents: 1n,
      idempotencyKey: null,
      metadata: null,
      creditsChargedMicro: 0n,
      billable: true,
    }),
  );

  const found = await eventRepo.findOneByOrFail({ id: saved.id });
  expect(found.creditsChargedMicro).toBe(0n);
  expect(found.billable).toBe(true);
  expect(found.tierKey).toBeNull();
  expect(found.waivedReason).toBeNull();
});

// Regression lock for the `= 0n` JS initializer on UsageEvent.creditsChargedMicro.
// TypeORM's postgres driver runs the bigintTransformer BEFORE its undefined/default
// check (PostgresDriver.preparePersistentValue → transformer.to(undefined) → null),
// so an OMITTED transformer+bigint column becomes an explicit NULL and violates the
// NOT NULL constraint — the SQL DEFAULT 0 never applies. The field initializer keeps
// the omitted-property insert working (0n → '0'). billable has NO transformer, so its
// SQL DEFAULT true DOES apply on omission. If someone drops the `= 0n` initializer,
// this test fails with a NOT NULL violation on credits_charged_micro.
it('omitted credit columns fall back to defaults (0 credits, billable=true) — no NOT NULL violation', async () => {
  const orgRepo = ds.getRepository(Organization);
  const org = await orgRepo.save(orgRepo.create({ name: 'Credit Columns Omitted Org' }));
  const model = await ds.getRepository(Model).findOneByOrFail({ slug: 'claude-opus-5-6' });
  const modelPrice = await ds.getRepository(ModelPrice).findOneByOrFail({ modelId: model.id });

  const eventRepo = ds.getRepository(UsageEvent);
  // Deliberately DO NOT set creditsChargedMicro or billable — mirrors every
  // pre-Task-9 call site that has no knowledge of the credit columns.
  const saved = await eventRepo.save(
    eventRepo.create({
      orgId: org.id,
      occurredAt: new Date('2026-07-05T00:00:00.000Z'),
      name: 'agent',
      description: null,
      modelId: model.id,
      modelPriceId: modelPrice.id,
      inputTokens: 10n,
      outputTokens: 5n,
      cacheWriteTokens: 0n,
      cacheReadTokens: 0n,
      costCents: 1n,
      idempotencyKey: null,
      metadata: null,
    }),
  );

  const found = await eventRepo.findOneByOrFail({ id: saved.id });
  expect(typeof found.creditsChargedMicro).toBe('bigint');
  expect(found.creditsChargedMicro).toBe(0n);
  expect(found.billable).toBe(true);
});

it('round-trips credits_charged_micro on usage_rollups as bigint, including ON CONFLICT accumulation', async () => {
  const orgRepo = ds.getRepository(Organization);
  const org = await orgRepo.save(orgRepo.create({ name: 'Credit Rollup Test Org' }));
  const periodStart = new Date('2026-07-01T00:00:00.000Z');

  await ds.query(
    `INSERT INTO usage_rollups (org_id, period_type, period_start, source_type, total_cost_cents, event_count, credits_charged_micro, updated_at)
     VALUES ($1, 'day', $2, 'llm', 100, 1, $3, now())`,
    [org.id, periodStart, '9318182'],
  );

  const rollupRepo = ds.getRepository(UsageRollup);
  const first = await rollupRepo.findOneByOrFail({ orgId: org.id, periodType: 'day', periodStart, sourceType: 'llm' });
  expect(first.creditsChargedMicro).toBe(9_318_182n);
  expect(typeof first.creditsChargedMicro).toBe('bigint');

  // Accumulate onto the same row (mirrors the record()-path's ON CONFLICT DO UPDATE).
  await ds.query(
    `INSERT INTO usage_rollups (org_id, period_type, period_start, source_type, total_cost_cents, event_count, credits_charged_micro, updated_at)
     VALUES ($1, 'day', $2, 'llm', 50, 1, $3, now())
     ON CONFLICT (org_id, period_type, period_start, source_type)
     DO UPDATE SET total_cost_cents = usage_rollups.total_cost_cents + EXCLUDED.total_cost_cents,
                   event_count = usage_rollups.event_count + EXCLUDED.event_count,
                   credits_charged_micro = usage_rollups.credits_charged_micro + EXCLUDED.credits_charged_micro,
                   updated_at = now()`,
    [org.id, periodStart, '4659091'],
  );

  const accumulated = await rollupRepo.findOneByOrFail({ orgId: org.id, periodType: 'day', periodStart, sourceType: 'llm' });
  expect(accumulated.creditsChargedMicro).toBe(13_977_273n);
});
