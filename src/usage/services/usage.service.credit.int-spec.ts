import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { ProviderSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/providerSource.enum';
import { TierKeyENUM } from '@redbricksoftware/token-svc-shared-dto/enums/tierKey.enum';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { CatalogService } from '../../catalog/services/catalog.service.js';
import { CreditPricing } from '../../credit/entities/credit-pricing.entity.js';
import { TierCreditRate } from '../../credit/entities/tier-credit-rate.entity.js';
import { CreditBalanceCacheService } from '../../credit/services/credit-balance-cache.service.js';
import { MICRO_CREDITS_PER_CREDIT, roundDiv } from '../../credit/shared/credit.helpers.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { TierCreditRateService } from '../../credit/services/tier-credit-rate.service.js';
import { TierRateChangeNotifier } from '../../credit/services/tier-rate-change-notifier.service.js';
import { SvcNotifyClient } from '../../shared/svc-notify.client.js';
import { QUEUE_NAME, RATE_CHANGE_QUEUE_NAME } from '../../jobs/queue.constants.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { CreditReservationService } from '../../credit-policy/services/credit-reservation.service.js';
import { UsageEvent } from '../entities/usage-event.entity.js';
import { UsageRollup } from '../entities/usage-rollup.entity.js';
import { CostService } from './cost.service.js';
import { UsageService } from './usage.service.js';
import type { PostUsageDto } from '../dto/post-usage.dto.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

/**
 * Flux Credit Core Task 9b: usage.service.ts's record() freezes
 * creditsChargedMicro/billable/waivedReason/tierCreditRateId/tierKey/tierVersion
 * from an explicit `creditCtx` third argument — never from the DTO body. This
 * suite exercises that freeze end-to-end against a real Postgres (real
 * migrations, real tier-rate publish flow) rather than mocking
 * TierCreditRateService, so a wiring mistake in the module graph or the SQL
 * rollup accumulation surfaces as a real failure.
 */
describe('UsageService credit freeze (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let svc: UsageService;
  let tierRates: TierCreditRateService;
  let pricing: CreditPricingService;
  let ds: DataSource;
  let redisClient: Redis;
  let queue: Queue;
  let orgId: string;
  let publishedRateId: string;

  const DEEP_RATE = { inPerCredit: 440, outPerCredit: 88, cacheReadPerCredit: 4400, cacheWritePerCredit: 352 };

  beforeAll(async () => {
    infra = await acquireIntInfra();
    process.env.REDIS_URL = infra.redisUrl;
    process.env.CURSOR_SIGNING_SECRET ??= 'test-cursor-signing-secret-min-32-ch';
    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: [Organization, Llm, Model, ModelPrice, UsageEvent, UsageRollup, CreditPricing, TierCreditRate],
          synchronize: false,
        }),
        TypeOrmModule.forFeature([Organization, Llm, Model, ModelPrice, UsageEvent, UsageRollup, CreditPricing, TierCreditRate]),
        BullModule.forRoot({ connection: { url: infra.redisUrl, maxRetriesPerRequest: null } }),
        BullModule.registerQueue({ name: QUEUE_NAME }, { name: RATE_CHANGE_QUEUE_NAME }),
      ],
      providers: [
        CatalogService,
        CostService,
        UsageService,
        // TOK-BUG-038: UsageService also injects CreditReservationService
        // (consume-on-record for the credit ledger). This suite never passes a
        // creditReservationId, so a stub satisfies DI without dragging
        // CreditPolicyService + the credit repos into the graph — the real
        // netting is covered end-to-end by test/credit-reservation.e2e-spec.ts.
        { provide: CreditReservationService, useValue: { consumeIn: jest.fn() } },
        CreditBalanceCacheService,
        redisTestProvider(),
        CreditPricingService,
        TierCreditRateService,
        TierRateChangeNotifier,
        // Flux D Task 26: this suite's tierRates.publish() calls never set
        // notifyTenants=true, so a stub is sufficient to satisfy DI.
        { provide: SvcNotifyClient, useValue: { sendBillingEvent: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
      ],
    }).compile();
    svc = module.get(UsageService);
    tierRates = module.get(TierCreditRateService);
    pricing = module.get(CreditPricingService);
    ds = module.get(DataSource);
    redisClient = module.get(REDIS_CLIENT);
    queue = module.get<Queue>(getQueueToken(QUEUE_NAME));
    await module.init();

    // Credit peg — required by TierCreditRateService.publish() (reads current()).
    await pricing.setPeg(990_000n, new Date('2020-01-01'), 'seed');

    // A PUBLISHED DEEP 1.0 tier rate targeting the migration-seeded
    // anthropic/claude-opus-5-6 catalog model, so publish() can resolve a real
    // ModelPrice without any manual catalog seeding (mirrors
    // tier-credit-rate.service.int-spec.ts's BASE_DRAFT convention).
    const draft = await tierRates.createDraft({
      tierKey: TierKeyENUM.DEEP,
      version: '1.0',
      provider: 'anthropic',
      modelSlug: 'claude-opus-5-6',
      ...DEEP_RATE,
    });
    const published = await tierRates.publish(draft.id, 'seed-admin');
    publishedRateId = published.id;
  });

  beforeEach(async () => {
    await ds.query(`TRUNCATE usage_rollups, usage_events RESTART IDENTITY CASCADE`);
    await ds.query(`DELETE FROM organizations`);
    const result: Array<{ id: string }> = await ds.query(`INSERT INTO organizations (name) VALUES ($1) RETURNING id`, ['Test Org']);
    orgId = result[0].id;
    await queue.drain(true);
    await queue.clean(0, 1000, 'completed');
    await queue.clean(0, 1000, 'failed');
  });

  afterAll(async () => {
    await queue.close();
    await redisClient.quit();
    await module.close();
  });

  // 2000 in / 400 out / 1000 cacheRead / 0 cacheWrite against DEEP_RATE:
  // 2000/440 + 400/88 + 1000/4400 + 0/352 = 9.318181818... credits
  // -> 9_318_182 micro-credits after round-half-up (roundDiv).
  const creditDto = (overrides: Partial<PostUsageDto> = {}): PostUsageDto => ({
    name: 'agent',
    occurredAt: new Date().toISOString(),
    llm: 'anthropic',
    model: 'claude-sonnet-5-6',
    inputTokens: '2000',
    outputTokens: '400',
    cacheReadTokens: '1000',
    cacheWriteTokens: '0',
    ...overrides,
  });

  it('KF_TIER: freezes creditsChargedMicro from the published DEEP 1.0 rate, marks billable, and stamps tier fields', async () => {
    const result = await svc.record(orgId, creditDto(), { providerSource: ProviderSourceENUM.KF_TIER, tierKey: TierKeyENUM.DEEP, tierVersion: '1.0' });
    const event = result.event!;
    expect(event.creditsChargedMicro).toBe(9_318_182n);
    expect(event.billable).toBe(true);
    expect(event.waivedReason).toBeNull();
    expect(event.tierCreditRateId).toBe(publishedRateId);
    expect(event.tierKey).toBe(TierKeyENUM.DEEP);
    expect(event.tierVersion).toBe('1.0');
    expect(event.costCents).toBeGreaterThan(0n); // cost still recorded regardless of billing source
  });

  it('keeps what a call cost, next to the cents that are rounded up (token-svc-012-05)', async () => {
    const { event } = await svc.record(orgId, creditDto({ inputTokens: '10', outputTokens: '0', cacheReadTokens: '0' }), {});
    const [row] = await ds.query<Array<{ cost_cents: string; cost_micro_cents: string; rate: string }>>(
      `SELECT e.cost_cents, e.cost_micro_cents, p.input_micro_cents_per_token AS rate FROM usage_events e JOIN model_prices p ON p.id = e.model_price_id WHERE e.id = $1`,
      [event!.id],
    );
    expect(BigInt(row.cost_micro_cents)).toBe(10n * BigInt(row.rate));
    expect(row.cost_cents).toBe('1');
  });

  it('KF_TIER: accumulates credits_charged_micro into the rollups', async () => {
    const result = await svc.record(orgId, creditDto(), { providerSource: ProviderSourceENUM.KF_TIER, tierKey: TierKeyENUM.DEEP, tierVersion: '1.0' });
    expect(result.rollups.length).toBe(4);
    for (const r of result.rollups) {
      expect(r.creditsChargedMicro).toBe(9_318_182n);
    }

    // A second event in the same periods must ADD, not overwrite.
    const second = await svc.record(orgId, creditDto(), { providerSource: ProviderSourceENUM.KF_TIER, tierKey: TierKeyENUM.DEEP, tierVersion: '1.0' });
    for (const r of second.rollups) {
      expect(r.creditsChargedMicro).toBe(9_318_182n * 2n);
    }
  });

  it('BYO: waives credits but still records cost', async () => {
    const result = await svc.record(orgId, creditDto(), { providerSource: ProviderSourceENUM.BYO });
    const event = result.event!;
    expect(event.creditsChargedMicro).toBe(0n);
    expect(event.billable).toBe(false);
    expect(event.waivedReason).toBe('BYO');
    expect(event.tierCreditRateId).toBeNull();
    expect(event.tierKey).toBeNull();
    expect(event.costCents).toBeGreaterThan(0n);
  });

  // R1 — the third arm. Priced from the row's OWN cost at the seeded peg
  // (990_000 micro-cents per credit), so the expectation is derived from the
  // cost the catalog actually produced rather than hardcoded: that is exactly
  // the reproducibility property an auditor needs from (cost_cents, peg).
  const expectedPlatformCredits = (costCents: bigint): bigint => roundDiv(costCents * 1_000_000n * MICRO_CREDITS_PER_CREDIT, 990_000n);

  it('PLATFORM: charges credits from the ACTUAL cost at the peg, billable, with no tier named', async () => {
    const result = await svc.record(orgId, creditDto(), { providerSource: ProviderSourceENUM.PLATFORM });
    const event = result.event!;
    expect(event.costCents).toBeGreaterThan(0n);
    expect(event.creditsChargedMicro).toBe(expectedPlatformCredits(event.costCents!));
    expect(event.creditsChargedMicro).toBeGreaterThan(0n);
    expect(event.billable).toBe(true);
    expect(event.waivedReason).toBeNull();
    expect(event.tierCreditRateId).toBeNull();
    expect(event.tierKey).toBeNull();
    expect(event.tierVersion).toBeNull();
    expect(event.providerSource).toBe(ProviderSourceENUM.PLATFORM);
  });

  it('PLATFORM: the charge lands in the rollups, so it counts against the org allotment', async () => {
    const result = await svc.record(orgId, creditDto(), { providerSource: ProviderSourceENUM.PLATFORM });
    const expected = expectedPlatformCredits(result.event!.costCents!);
    expect(result.rollups.length).toBe(4);
    for (const r of result.rollups) expect(r.creditsChargedMicro).toBe(expected);
  });

  it('PLATFORM: the DB row carries provider_source, so a platform-funded charge is distinguishable at rest', async () => {
    const result = await svc.record(orgId, creditDto(), { providerSource: ProviderSourceENUM.PLATFORM });
    const rows: Array<{ provider_source: string | null }> = await ds.query(`SELECT provider_source FROM usage_events WHERE id = $1`, [result.event!.id]);
    expect(rows[0].provider_source).toBe('PLATFORM');
  });

  it('org-scoped path: provider_source stays NULL — absence is "unknown", never a BYO waiver', async () => {
    const result = await svc.record(orgId, creditDto());
    const rows: Array<{ provider_source: string | null }> = await ds.query(`SELECT provider_source FROM usage_events WHERE id = $1`, [result.event!.id]);
    expect(rows[0].provider_source).toBeNull();
  });

  it('assistant: waives credits regardless of providerSource', async () => {
    const result = await svc.record(orgId, creditDto(), { assistant: true });
    const event = result.event!;
    expect(event.creditsChargedMicro).toBe(0n);
    expect(event.billable).toBe(false);
    expect(event.waivedReason).toBe('ASSISTANT');
    expect(event.costCents).toBeGreaterThan(0n);
  });

  it('no creditCtx (org-scoped path): billable stays true with zero credits and no waiver', async () => {
    const result = await svc.record(orgId, creditDto());
    const event = result.event!;
    expect(event.creditsChargedMicro).toBe(0n);
    expect(event.billable).toBe(true);
    expect(event.waivedReason).toBeNull();
    expect(event.tierCreditRateId).toBeNull();
    expect(event.tierKey).toBeNull();
    expect(event.tierVersion).toBeNull();
  });

  it('KF_TIER with no published rate for the given version throws BadRequestException', async () => {
    await expect(svc.record(orgId, creditDto(), { providerSource: ProviderSourceENUM.KF_TIER, tierKey: TierKeyENUM.SWIFT, tierVersion: '9.9' })).rejects.toThrow(/no published tier rate/);
  });

  // FIX 1 (review): a malformed KF_TIER intent (providerSource set, tier fields
  // missing) must fail LOUD instead of silently recording billable=true/credits=0.
  it('KF_TIER missing tierVersion rejects loudly (no silent under-charge)', async () => {
    await expect(svc.record(orgId, creditDto(), { providerSource: ProviderSourceENUM.KF_TIER, tierKey: TierKeyENUM.DEEP })).rejects.toThrow(/requires both tierKey and tierVersion/);
    // And it must NOT have written a partial event.
    const count = await ds.getRepository(UsageEvent).count({ where: { orgId } });
    expect(count).toBe(0);
  });

  // The "CAPPED path" test that lived here was DELETED (not fixed) —
  // FLUX-UX-1 C3 (1781120000000-drop-cents-budget-dimension.ts) removed the
  // per-period cents cutoff along with org_budget_configs, and with it the
  // capped/uncapped INSERT branching in UsageService.record(): there is now a
  // single unconditional accumulate INSERT (see the "FLUX-UX-1 C3: unconditional
  // accumulate" comment at its call site), so the "$6 credits param in the
  // CAPPED INSERT" this test targeted no longer exists — it was inserting into
  // a dropped table and had been failing with "relation org_budget_configs does
  // not exist" since that migration landed, never caught before because this
  // int-spec had never run against real Postgres since. Its coverage intent
  // (record() accumulates credits_charged_micro into all 4 rollups) is already
  // proven, more thoroughly (across two events, not one), by 'KF_TIER:
  // accumulates credits_charged_micro into the rollups' above — this deletion
  // drops zero live coverage.

  // Waiver precedence: assistant is checked FIRST, so it wins even when a full
  // KF_TIER intent is also present — the event is waived, never tier-charged.
  it('precedence: assistant wins over a concurrently-supplied KF_TIER intent (no tier charge)', async () => {
    const result = await svc.record(orgId, creditDto(), { assistant: true, providerSource: ProviderSourceENUM.KF_TIER, tierKey: TierKeyENUM.DEEP, tierVersion: '1.0' });
    const event = result.event!;
    expect(event.creditsChargedMicro).toBe(0n);
    expect(event.waivedReason).toBe('ASSISTANT');
    expect(event.billable).toBe(false);
    expect(event.tierCreditRateId).toBeNull();
    expect(event.tierKey).toBeNull();
    expect(event.tierVersion).toBeNull();
  });
});
