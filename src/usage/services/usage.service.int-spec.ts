import { BadRequestException } from '@nestjs/common';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { Llm } from '../../catalog/entities/llm.entity.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { CatalogService } from '../../catalog/services/catalog.service.js';
import { CreditPricing } from '../../credit/entities/credit-pricing.entity.js';
import { TierCreditRate } from '../../credit/entities/tier-credit-rate.entity.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { TierCreditRateService } from '../../credit/services/tier-credit-rate.service.js';
import { TierRateChangeNotifier } from '../../credit/services/tier-rate-change-notifier.service.js';
import { SvcNotifyClient } from '../../shared/svc-notify.client.js';
import { JOB_NAMES, QUEUE_NAME, RATE_CHANGE_QUEUE_NAME } from '../../jobs/queue.constants.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { CreditReservationService } from '../../credit-policy/services/credit-reservation.service.js';
import { CreditBalanceCacheService } from '../../credit/services/credit-balance-cache.service.js';
import { UsageEvent } from '../entities/usage-event.entity.js';
import { UsageRollup } from '../entities/usage-rollup.entity.js';
import { CostService } from './cost.service.js';
import { UsageService } from './usage.service.js';
import type { PostUsageDto } from '../dto/post-usage.dto.js';
import type { EvaluateCreditThresholdsJob } from '../../jobs/job-payloads.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { getAllPeriodStarts } from '../../shared/period.helpers.js';
import { PAST_SKEW_MS } from '../../shared/time.helpers.js';
import { redisTestProvider } from '../../../test/helpers/redis-test-provider.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

describe('UsageService (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let module: TestingModule;
  let svc: UsageService;
  let ds: DataSource;
  let redisClient: Redis;
  let queue: Queue;
  let orgId: string;

  beforeAll(async () => {
    infra = await acquireIntInfra();
    process.env.REDIS_URL = infra.redisUrl;
    // Required by encodeUsageCursor / decodeUsageCursor (usage-cursor.ts:21).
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
      // CreditPricingService + TierCreditRateService (Flux Credit Core Task 9b):
      // UsageService now injects TierCreditRateService for the creditCtx freeze
      // path. This suite never passes creditCtx, so the credit tables stay
      // empty and unused here — real credit-freeze behavior is covered by
      // usage.service.credit.int-spec.ts.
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
        // Flux D Task 26: this suite never publishes a tier rate with
        // notifyTenants=true, so a stub is sufficient to satisfy DI.
        { provide: SvcNotifyClient, useValue: { sendBillingEvent: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
      ],
    }).compile();
    svc = module.get(UsageService);
    ds = module.get(DataSource);
    redisClient = module.get(REDIS_CLIENT);
    queue = module.get<Queue>(getQueueToken(QUEUE_NAME));
    await module.init();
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

  const baseDto = (overrides: Partial<PostUsageDto> = {}): PostUsageDto => ({
    name: 'agent',
    occurredAt: new Date().toISOString(),
    llm: 'anthropic',
    model: 'claude-sonnet-5-6',
    inputTokens: '1000',
    outputTokens: '500',
    ...overrides,
  });

  it('records an event and creates 4 rollups summing to cost', async () => {
    const result = await svc.record(orgId, baseDto());
    expect(result.replayed).toBe(false);
    expect(result.rollups.length).toBe(4);
    for (const r of result.rollups) {
      expect(r.totalCostCents).toBe(result.event!.costCents);
      expect(r.eventCount).toBe(1n);
    }
  });

  it('records an STT event costed by audio-second (zero tokens)', async () => {
    // Seeded whisper-1: 10000 µ¢/s. 600 s → 6e6 µ¢ = 6¢.
    const result = await svc.record(orgId, baseDto({ llm: 'openai', model: 'whisper-1', inputTokens: '0', outputTokens: '0', durationSec: '600' }));
    expect(result.event!.costCents).toBe(6n);
    for (const r of result.rollups) expect(r.totalCostCents).toBe(6n);
  });

  it('records a TTS event costed by character (zero tokens)', async () => {
    // Seeded tts-1: 1500 µ¢/char. 2000 chars → 3e6 µ¢ = 3¢.
    const result = await svc.record(orgId, baseDto({ llm: 'openai', model: 'tts-1', inputTokens: '0', outputTokens: '0', characterCount: '2000' }));
    expect(result.event!.costCents).toBe(3n);
  });

  it('records a RAG embedding event costed by input tokens (seeded embedding model)', async () => {
    // Seeded text-embedding-3-small: 2 µ¢/token. 1e6 tokens → 2e6 µ¢ = 2¢.
    const result = await svc.record(orgId, baseDto({ llm: 'openai', model: 'text-embedding-3-small', inputTokens: '1000000', outputTokens: '0' }));
    expect(result.event!.costCents).toBe(2n);
  });

  it('idempotency replay returns same event id without doubling rollups', async () => {
    const dto = baseDto({ idempotencyKey: 'abc-1' });
    const a = await svc.record(orgId, dto);
    const b = await svc.record(orgId, dto);
    expect(b.replayed).toBe(true);
    expect(b.event!.id).toBe(a.event!.id);
    for (const r of b.rollups) expect(r.totalCostCents).toBe(a.event!.costCents);
  });

  it('idempotency replay only returns the 4 rollups bound to the original event period', async () => {
    // Push the seeded current-price effective_from back so we can use historical occurredAt values.
    await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01T00:00:00Z' WHERE effective_to IS NULL`);

    // Record event A in January 2024 (4 rollups for day/week/month/year of that date).
    // Backdated fixtures go through the admin path ({} creditCtx) — the org path
    // rejects occurredAt beyond PAST_SKEW_MS (roulette M1).
    const aDto = baseDto({ occurredAt: '2024-01-15T12:00:00.000Z', idempotencyKey: 'replay-A' });
    const a = await svc.record(orgId, aDto, {});
    // Record event B in June 2024 (different day/week/month period rows; same year).
    const bDto = baseDto({ occurredAt: '2024-06-15T12:00:00.000Z' });
    await svc.record(orgId, bDto, {});

    // Total rollup rows in DB now: 7 (day/week/month for A + day/week/month for B + 1 shared year).
    const total = await ds.getRepository(UsageRollup).count({ where: { orgId } });
    expect(total).toBe(7);

    // Replay A — should return ONLY A's 4 rollups (not all 7).
    const replay = await svc.record(orgId, aDto, {});
    expect(replay.replayed).toBe(true);
    expect(replay.rollups.length).toBe(4);

    const aPeriods = getAllPeriodStarts(new Date(aDto.occurredAt));
    const periodTypes = replay.rollups.map((r) => r.periodType).sort();
    expect(periodTypes).toEqual(['day', 'month', 'week', 'year']);
    for (const r of replay.rollups) {
      expect(r.periodStart.getTime()).toBe(aPeriods[r.periodType].getTime());
    }
    // Sanity: A's costCents recovered.
    expect(a.event!.costCents).toBe(replay.event!.costCents);
  });

  it('50 parallel inserts produce correct totals', async () => {
    const dtos = Array.from({ length: 50 }, () => baseDto());
    const results = await Promise.all(dtos.map((d) => svc.record(orgId, d)));
    const expected = results.reduce((sum, r) => sum + r.event!.costCents!, 0n);
    const finalRollup = await ds.getRepository(UsageRollup).findOne({ where: { orgId, periodType: 'year' } });
    expect(finalRollup!.totalCostCents).toBe(expected);
    expect(finalRollup!.eventCount).toBe(50n);
  });

  it('rejects occurredAt 1h in the future', async () => {
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    await expect(svc.record(orgId, baseDto({ occurredAt: future }))).rejects.toThrow(/future/);
  });

  // Roulette M1 (2026-07-10): without a past bound, an org key-holder could
  // backdate occurredAt into an old, under-cutoff period and route around the
  // current period's budget hard-cutoff. The org-scoped self-reporting path
  // (no creditCtx) is bounded; the admin path (creditCtx present — svc's
  // runEventsConsumer backfill/reconciliation) keeps its backfill freedom.
  describe('occurredAt past-skew bound (org path only)', () => {
    it('rejects org-path occurredAt older than the past-skew window', async () => {
      const past = new Date(Date.now() - PAST_SKEW_MS - 60_000).toISOString();
      await expect(svc.record(orgId, baseDto({ occurredAt: past }))).rejects.toThrow(/past/);
    });

    it('accepts org-path occurredAt inside the past-skew window', async () => {
      await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01T00:00:00Z' WHERE effective_to IS NULL`);
      const recent = new Date(Date.now() - PAST_SKEW_MS + 60 * 60_000).toISOString(); // 1h inside the window
      const result = await svc.record(orgId, baseDto({ occurredAt: recent }));
      expect(result.replayed).toBe(false);
      expect(result.event).not.toBeNull();
    });

    it('admin path (creditCtx present) may backfill events older than the window', async () => {
      await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01T00:00:00Z' WHERE effective_to IS NULL`);
      const result = await svc.record(orgId, baseDto({ occurredAt: '2024-01-15T12:00:00.000Z' }), {});
      expect(result.replayed).toBe(false);
      expect(result.event).not.toBeNull();
    });
  });

  // TOKSVC-BUG-034: a non-integer token field must 400 at the BigInt guard, not
  // surface a RangeError-driven 500 before the service's own bounds checks run.
  it('rejects a non-integer inputTokens with a 400 (BadRequestException), not a 500', async () => {
    await expect(svc.record(orgId, baseDto({ inputTokens: '1.5' }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a garbage characterCount with a 400 (BadRequestException)', async () => {
    await expect(svc.record(orgId, baseDto({ llm: 'openai', model: 'tts-1', inputTokens: '0', outputTokens: '0', characterCount: 'lots' }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects inactive org', async () => {
    await ds.query(`UPDATE organizations SET is_active = false WHERE id = $1`, [orgId]);
    await expect(svc.record(orgId, baseDto())).rejects.toThrow(/inactive/);
  });

  describe('listForOrg', () => {
    async function seedEvent(overrides: Partial<PostUsageDto> = {}) {
      // Admin path ({} creditCtx): seeds use backdated occurredAt values, which
      // the org path rejects beyond PAST_SKEW_MS (roulette M1).
      return svc.record(orgId, baseDto(overrides), {});
    }

    it('returns empty result when no events exist', async () => {
      const result = await svc.listForOrg(orgId);
      expect(result.items).toHaveLength(0);
      expect(result.nextCursor).toBeNull();
    });

    // Serializer-drift fix (2026-07-11): serializeUsageEvent (serialize.ts)
    // resolves llm/model/currency off e.model, e.model.llm, and
    // e.organization — this proves the leftJoinAndSelect chain actually
    // populates them against a real Postgres row, not just a mocked repo.
    it('eager-loads model/model.llm/organization relations required by serializeUsageEvent', async () => {
      await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01T00:00:00Z' WHERE effective_to IS NULL`);
      await seedEvent({ occurredAt: '2024-01-01T10:00:00.000Z' });
      const result = await svc.listForOrg(orgId);
      expect(result.items).toHaveLength(1);
      const [item] = result.items;
      expect(item.model?.slug).toBe('claude-sonnet-5-6');
      expect(item.model?.llm?.slug).toBe('anthropic');
      expect(item.organization?.currency).toBe('USD');
    });

    it('returns all 3 events in DESC order with no nextCursor', async () => {
      await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01T00:00:00Z' WHERE effective_to IS NULL`);
      await seedEvent({ occurredAt: '2024-01-01T10:00:00.000Z' });
      await seedEvent({ occurredAt: '2024-01-02T10:00:00.000Z' });
      await seedEvent({ occurredAt: '2024-01-03T10:00:00.000Z' });
      const result = await svc.listForOrg(orgId);
      expect(result.items).toHaveLength(3);
      expect(result.nextCursor).toBeNull();
      // Verify descending order
      expect(result.items[0].occurredAt >= result.items[1].occurredAt).toBe(true);
      expect(result.items[1].occurredAt >= result.items[2].occurredAt).toBe(true);
    });

    it('paginates: limit 2 returns first page + cursor; second page returns remaining item + null cursor', async () => {
      await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01T00:00:00Z' WHERE effective_to IS NULL`);
      await seedEvent({ occurredAt: '2024-01-01T10:00:00.000Z' });
      await seedEvent({ occurredAt: '2024-01-02T10:00:00.000Z' });
      await seedEvent({ occurredAt: '2024-01-03T10:00:00.000Z' });

      const page1 = await svc.listForOrg(orgId, { limit: 2 });
      expect(page1.items).toHaveLength(2);
      expect(page1.nextCursor).not.toBeNull();

      const page2 = await svc.listForOrg(orgId, { limit: 2, cursor: page1.nextCursor! });
      expect(page2.items).toHaveLength(1);
      expect(page2.nextCursor).toBeNull();

      // All 3 distinct events across both pages
      const allIds = [...page1.items, ...page2.items].map((e) => e.id);
      expect(new Set(allIds).size).toBe(3);
    });

    it('filters by from/to range and excludes out-of-range events', async () => {
      await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01T00:00:00Z' WHERE effective_to IS NULL`);
      await seedEvent({ occurredAt: '2024-01-01T10:00:00.000Z' });
      await seedEvent({ occurredAt: '2024-03-15T10:00:00.000Z' });
      await seedEvent({ occurredAt: '2024-06-01T10:00:00.000Z' });

      const result = await svc.listForOrg(orgId, {
        from: '2024-02-01T00:00:00.000Z',
        to: '2024-04-01T00:00:00.000Z',
      });
      expect(result.items).toHaveLength(1);
      expect(result.items[0].occurredAt.toISOString()).toBe('2024-03-15T10:00:00.000Z');
      expect(result.nextCursor).toBeNull();
    });

    // Roulette L4 (2026-07-10): `to` must be an EXCLUSIVE upper bound, matching
    // the documented semantics of the admin rollups/breakdown routes ("ISO-8601
    // upper bound (exclusive)"). Previously `<=` — a client reusing a `to` value
    // across endpoints double-counted the boundary row.
    it("treats 'to' as an exclusive upper bound", async () => {
      await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01T00:00:00Z' WHERE effective_to IS NULL`);
      await seedEvent({ occurredAt: '2024-03-15T10:00:00.000Z' });
      const result = await svc.listForOrg(orgId, { to: '2024-03-15T10:00:00.000Z' });
      expect(result.items).toHaveLength(0);
      const inclusive = await svc.listForOrg(orgId, { to: '2024-03-15T10:00:00.001Z' });
      expect(inclusive.items).toHaveLength(1);
    });

    it('caps limit at 500 even when caller passes 1000', async () => {
      const result = await svc.listForOrg(orgId, { limit: 1000 });
      // No events seeded — just verify it doesn't throw and returns empty
      expect(result.items.length).toBeLessThanOrEqual(500);
      expect(result.nextCursor).toBeNull();
    });

    // TOKSVC-BUG-025/026: malformed paging/date params must 400, not 500. The
    // controllers forward Number(limit) (→ NaN) and raw from/to strings; NaN
    // previously reached .take(NaN + 1) and an Invalid Date reached the pg param
    // serializer, both surfacing a 500.
    it('rejects a non-numeric limit with a 400 (BadRequestException), not a 500', async () => {
      await expect(svc.listForOrg(orgId, { limit: Number('abc') })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects an unparseable from date with a 400 (BadRequestException)', async () => {
      await expect(svc.listForOrg(orgId, { from: 'garbage' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects an unparseable to date with a 400 (BadRequestException)', async () => {
      await expect(svc.listForOrg(orgId, { to: 'not-a-date' })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  it('enqueues evaluate-credit-thresholds after a fresh commit; idempotent replay does NOT enqueue it twice', async () => {
    // FLUX-UX-1 C3 (1781120000000-drop-cents-budget-dimension.ts) deleted the
    // cents-denominated EVALUATE_THRESHOLDS enqueue this test originally also
    // asserted — UsageService.record() now only enqueues the credit-denominated
    // job (see the "only threshold pass left" comment at its call site).
    const occurredAtIso = new Date('2024-03-15T12:30:00.000Z').toISOString();
    // Push the seeded current-price effective_from back so a 2024 occurredAt resolves a price.
    await ds.query(`UPDATE model_prices SET effective_from = '2020-01-01T00:00:00Z' WHERE effective_to IS NULL`);
    // Admin path ({} creditCtx): 2024 occurredAt is beyond the org path's PAST_SKEW_MS bound.
    await svc.record(orgId, baseDto({ occurredAt: occurredAtIso }), {});
    // Enqueue is fire-and-forget; allow microtask flush.
    await new Promise((r) => setTimeout(r, 50));

    const jobs = await queue.getJobs(['waiting', 'delayed', 'active', 'completed']);
    expect(jobs.length).toBe(1);

    // Flux D Task 15: the credit-denominated job carries only orgId
    // (self-healing — CreditThresholdEvaluatorService recomputes spend on every run).
    const creditJob = jobs.find((j) => j.name === JOB_NAMES.EVALUATE_CREDIT_THRESHOLDS)!;
    expect(creditJob).toBeDefined();
    expect((creditJob.data as EvaluateCreditThresholdsJob).orgId).toBe(orgId);

    // Idempotent replay path — first call enqueues one, second call enqueues none.
    await queue.drain(true);
    await queue.clean(0, 1000, 'completed');
    await queue.clean(0, 1000, 'failed');

    const dto = baseDto({ occurredAt: occurredAtIso, idempotencyKey: 'idem-X' });
    await svc.record(orgId, dto, {});
    await new Promise((r) => setTimeout(r, 50));
    const countAfterFirst = await queue.getJobs(['waiting', 'delayed', 'active', 'completed']);
    expect(countAfterFirst.length).toBe(1);

    await svc.record(orgId, dto, {}); // replay — should NOT enqueue
    await new Promise((r) => setTimeout(r, 50));
    const countAfterReplay = await queue.getJobs(['waiting', 'delayed', 'active', 'completed']);
    expect(countAfterReplay.length).toBe(1);
  });

  // The cents-denominated "atomic budget cutoff (TOCTOU close)" describe block
  // that lived here was DELETED (not fixed) — FLUX-UX-1 C3 / ruling #10
  // (1781120000000-drop-cents-budget-dimension.ts) intentionally dropped
  // org_budget_configs, budget_reservations, and usage_rollups.reserved_cents;
  // enforcement moved ahead of the run into assertCreditsAvailable. These tests
  // exercised a cutoff gate in record() that no longer exists — every one of
  // them failed with "relation org_budget_configs does not exist" (never
  // caught before because this int-spec had never run against real Postgres
  // since that migration landed). record() itself keeps ample coverage above
  // and below this point (rollup correctness, idempotency, concurrency,
  // validation, listForOrg) — this deletion drops zero live coverage.

  it('balance returned by record() reflects only llm rollup even when a connector_api rollup exists for the same period', async () => {
    // Arrange: seed a connector_api rollup row for the current period (totalCostCents=0)
    // AND an existing llm rollup row (totalCostCents=5000) for the same period.
    const now = new Date();
    const periods = getAllPeriodStarts(now);
    const existingLlmCost = 5000n;

    for (const p of ['day', 'week', 'month', 'year'] as const) {
      // llm row with existing cost
      await ds.query(
        `INSERT INTO usage_rollups (org_id, period_type, period_start, source_type, total_cost_cents, event_count, updated_at)
         VALUES ($1, $2, $3, 'llm', $4, 2, now())`,
        [orgId, p, periods[p], existingLlmCost.toString()],
      );
      // connector_api row with totalCostCents=0 (call-count only)
      await ds.query(
        `INSERT INTO usage_rollups (org_id, period_type, period_start, source_type, total_cost_cents, event_count, updated_at)
         VALUES ($1, $2, $3, 'connector_api', 0, 10, now())`,
        [orgId, p, periods[p]],
      );
    }

    // Act: record a new llm event
    const result = await svc.record(orgId, baseDto());
    expect(result.replayed).toBe(false);

    // Assert: rollups returned ONLY contain source_type='llm' rows (4 of them)
    expect(result.rollups).toHaveLength(4);
    for (const r of result.rollups) {
      expect(r.sourceType).toBe('llm');
      // Each llm rollup must include the existing 5000 + the new event cost
      expect(r.totalCostCents).toBeGreaterThan(existingLlmCost);
    }
  });

  it('METERING_ENABLED=false short-circuits record() without hitting DB', async () => {
    const configSvc = module.get(ConfigService);
    (configSvc.get as jest.Mock).mockReturnValueOnce('false');

    const result = await svc.record(orgId, baseDto());

    expect(result.skipped).toBe(true);
    expect(result.event).toBeNull();
    expect(result.rollups).toEqual([]);
  });
});
