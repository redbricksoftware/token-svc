/**
 * Unit tests for record()'s caller-facing guards and for the credit-hold
 * consume signal it now surfaces.
 *
 * Roulette 2026-08-12-usageservice-1-1/1-4/1-5:
 *   - 1-1: consumeIn's CreditConsumeResult was awaited and discarded, so the
 *     TOK-BUG-012 `expired` status — "the caller's only signal" that its hold
 *     was reaped mid-run and the capacity may already be re-reserved — died on
 *     this path. record() now returns it as `creditHoldStatus` and warn-logs the
 *     expired case.
 *   - 1-4: the four token fields were only upper-bounded, unlike their
 *     characterCount/durationSec siblings.
 *   - 1-5: an unparseable occurredAt passed BOTH skew gates (NaN comparisons are
 *     false) and reached the pg parameter serializer as an opaque 500.
 *
 * Plus the concurrent same-key 23505 catch branch, which had only
 * classifier-level coverage (isUsageIdemViolation in usage.service.spec.ts);
 * this mirrors connector-usage.service.spec.ts's mocked race tests.
 *
 * Fully hand-mocked (no testcontainers) — same harness shape as
 * usage.service.credit-cache.spec.ts, so this file runs in the fast `npm test`
 * unit suite.
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { DataSource, Repository } from 'typeorm';
import type { CreditReservationService } from '../../credit-policy/services/credit-reservation.service.js';
import type { CatalogService } from '../../catalog/services/catalog.service.js';
import type { CreditBalanceCacheService } from '../../credit/services/credit-balance-cache.service.js';
import type { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import type { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { PostUsageDto } from '../dto/post-usage.dto.js';
import { UsageEvent } from '../entities/usage-event.entity.js';
import { UsageRollup } from '../entities/usage-rollup.entity.js';
import { UsageService } from './usage.service.js';

const ORG_ID = 'org-1';
const HOLD_ID = '9f1c1c8e-0000-4000-8000-000000000001';

function usageDto(overrides: Partial<PostUsageDto> = {}): PostUsageDto {
  return {
    name: 'agent',
    occurredAt: new Date().toISOString(),
    llm: 'anthropic',
    model: 'claude-sonnet-4-6',
    inputTokens: '1000',
    outputTokens: '0',
    ...overrides,
  };
}

interface Harness {
  svc: UsageService;
  usageEventRepo: { findOne: jest.Mock; create: jest.Mock; save: jest.Mock; find: jest.Mock };
  /** The injected (non-transactional) UsageEvent repo — the 23505 re-read path. */
  events: { findOne: jest.Mock; manager: { getRepository: jest.Mock } };
  creditReservations: { consumeIn: jest.Mock };
  jobs: { add: jest.Mock };
}

function makeHarness(): Harness {
  const usageEventRepo = {
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((partial: Partial<UsageEvent>) => partial as UsageEvent),
    save: jest.fn((entity: Partial<UsageEvent>) => Promise.resolve({ ...entity, id: 'evt-1' }) as Promise<UsageEvent>),
    find: jest.fn().mockResolvedValue([]),
  };
  const usageRollupRepo = { find: jest.fn().mockResolvedValue([]) };

  const em = {
    getRepository: jest.fn((entity: unknown) => {
      if (entity === UsageEvent) return usageEventRepo;
      if (entity === UsageRollup) return usageRollupRepo;
      throw new Error(`unexpected entity passed to em.getRepository: ${String(entity)}`);
    }),
    query: jest.fn().mockResolvedValue([]),
  };

  const ds = { transaction: jest.fn(async (cb: (em: unknown) => Promise<unknown>) => cb(em)) };
  const orgRepo = { findOne: jest.fn().mockResolvedValue({ id: ORG_ID, isActive: true }) };
  const events = {
    findOne: jest.fn().mockResolvedValue(null),
    manager: { getRepository: jest.fn().mockReturnValue({ find: jest.fn().mockResolvedValue([]) }) },
  };
  const catalog = { resolvePriceAt: jest.fn().mockResolvedValue({ model: { id: 'model-1' }, price: { id: 'price-1' } }) };
  const cost = { microCents: jest.fn().mockReturnValue(500_000_000n) };
  const config = { get: jest.fn().mockReturnValue(undefined) };
  const jobs = { add: jest.fn().mockResolvedValue(undefined) };
  const creditBalanceCache = { incrBy: jest.fn().mockResolvedValue(undefined) };
  const creditReservations = { consumeIn: jest.fn().mockResolvedValue({ consumed: true, status: 'consumed' }) };

  const svc = new UsageService(
    orgRepo as unknown as Repository<Organization>,
    events as unknown as Repository<UsageEvent>,
    catalog as unknown as CatalogService,
    cost,
    ds as unknown as DataSource,
    creditBalanceCache as unknown as CreditBalanceCacheService,
    config as unknown as ConfigService,
    jobs as unknown as Queue,
    creditReservations as unknown as CreditReservationService,
    { resolveAtOrNull: jest.fn().mockResolvedValue(null) } as unknown as CreditPricingService,
    { resolvePublished: jest.fn().mockResolvedValue(null) } as unknown as CreditRateCardService,
  );

  return { svc, usageEventRepo, events, creditReservations, jobs };
}

describe('UsageService.record() — credit-hold consume status (roulette 1-1 / TOK-BUG-012)', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("surfaces status 'expired' AND warn-logs it with the org + reservation ids", async () => {
    const h = makeHarness();
    h.creditReservations.consumeIn.mockResolvedValue({ consumed: false, status: 'expired' });

    const result = await h.svc.record(ORG_ID, usageDto(), { billable: false, waivedReason: 'BYO' }, { creditReservationId: HOLD_ID });

    expect(result.creditHoldStatus).toBe('expired');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [message] = warnSpy.mock.calls[0] as unknown[];
    expect(String(message)).toContain(HOLD_ID);
    expect(String(message)).toContain(ORG_ID);
  });

  it("surfaces status 'consumed' quietly on the ordinary net-out path", async () => {
    const h = makeHarness();
    h.creditReservations.consumeIn.mockResolvedValue({ consumed: true, status: 'consumed' });

    const result = await h.svc.record(ORG_ID, usageDto(), { billable: false, waivedReason: 'BYO' }, { creditReservationId: HOLD_ID });

    expect(result.creditHoldStatus).toBe('consumed');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("surfaces status 'noop' quietly (unknown/wrong-org handle, or already settled)", async () => {
    const h = makeHarness();
    h.creditReservations.consumeIn.mockResolvedValue({ consumed: false, status: 'noop' });

    const result = await h.svc.record(ORG_ID, usageDto(), { billable: false, waivedReason: 'BYO' }, { creditReservationId: HOLD_ID });

    expect(result.creditHoldStatus).toBe('noop');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('refuses to consume a credit hold on the org-scoped path (creditCtx undefined)', async () => {
    const h = makeHarness();
    const result = await h.svc.record(ORG_ID, usageDto(), undefined, { creditReservationId: HOLD_ID });
    expect(result.creditHoldStatus).toBeUndefined();
    expect(h.creditReservations.consumeIn).not.toHaveBeenCalled();
  });

  it('omits the status entirely when no hold was named (consumeIn is never called)', async () => {
    const h = makeHarness();

    const result = await h.svc.record(ORG_ID, usageDto());

    expect(result.creditHoldStatus).toBeUndefined();
    expect(h.creditReservations.consumeIn).not.toHaveBeenCalled();
  });

  it('omits the status on an idempotent replay — a replay consumes nothing', async () => {
    const h = makeHarness();
    h.usageEventRepo.findOne.mockResolvedValue({ id: 'evt-existing', orgId: ORG_ID, occurredAt: new Date(), creditsChargedMicro: 0n });

    const result = await h.svc.record(ORG_ID, usageDto({ idempotencyKey: 'idem-1' }), undefined, { creditReservationId: HOLD_ID });

    expect(result.replayed).toBe(true);
    expect(result.creditHoldStatus).toBeUndefined();
    expect(h.creditReservations.consumeIn).not.toHaveBeenCalled();
  });
});

describe('UsageService.record() — Redis outage', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['never answers', () => new Promise(() => undefined)],
    ['fails', () => Promise.reject(new Error('redis down'))],
  ])('the charge returns when the threshold queue %s (003-03, 017-01)', async (_name, impl) => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const h = makeHarness();
    h.jobs.add.mockImplementation(impl);
    const result = await Promise.race([h.svc.record(ORG_ID, usageDto()), new Promise((resolve) => setTimeout(() => resolve('hung'), 1_000))]);
    expect(result).toMatchObject({ replayed: false });
    expect(h.jobs.add).toHaveBeenCalledTimes(1);
  });
});

describe('UsageService.record() — concurrent same-key 23505 replay branch', () => {
  const idemErr = { code: '23505', constraint: 'usage_events_idem_idx' };

  it('returns the committed winner as a replay when the INSERT loses the idempotency race', async () => {
    const h = makeHarness();
    const committed = { id: 'race-winner', orgId: ORG_ID, occurredAt: new Date(), creditsChargedMicro: 0n } as UsageEvent;
    h.usageEventRepo.save.mockRejectedValue(idemErr);
    h.events.findOne.mockResolvedValue(committed);

    const result = await h.svc.record(ORG_ID, usageDto({ idempotencyKey: 'idem-race' }), undefined, { creditReservationId: HOLD_ID });

    expect(result.replayed).toBe(true);
    expect(result.event).toBe(committed);
    // The re-read runs on the injected repo, NOT the aborted transaction's em.
    expect(h.events.findOne).toHaveBeenCalledWith({ where: { orgId: ORG_ID, idempotencyKey: 'idem-race' } });
    // The loser's transaction rolled back, taking its consumeIn with it — so the
    // status observed inside that dead txn must NOT be reported as fact.
    expect(result.creditHoldStatus).toBeUndefined();
    // A replay is not a new charge: no threshold-evaluation enqueue.
    expect(h.jobs.add).not.toHaveBeenCalled();
  });

  it('re-throws a 23505 on a different constraint rather than calling it a replay', async () => {
    const h = makeHarness();
    h.usageEventRepo.save.mockRejectedValue({ code: '23505', constraint: 'usage_events_pkey' });

    await expect(h.svc.record(ORG_ID, usageDto({ idempotencyKey: 'idem-race' }))).rejects.toMatchObject({ constraint: 'usage_events_pkey' });
    expect(h.events.findOne).not.toHaveBeenCalled();
  });

  it('re-throws the original 23505 when the winner row is gone on re-read', async () => {
    const h = makeHarness();
    h.usageEventRepo.save.mockRejectedValue(idemErr);
    h.events.findOne.mockResolvedValue(null);

    await expect(h.svc.record(ORG_ID, usageDto({ idempotencyKey: 'idem-race' }))).rejects.toMatchObject(idemErr);
  });
});

describe('UsageService.record() — non-negative token guards (roulette 1-4 / TOKSVC-BUG-034)', () => {
  it.each([
    ['inputTokens', { inputTokens: '-5' }],
    ['outputTokens', { outputTokens: '-1' }],
    ['cacheWriteTokens', { cacheWriteTokens: '-1' }],
    ['cacheReadTokens', { cacheReadTokens: '-1' }],
  ])('rejects a negative %s with a field-named 400', async (field, overrides) => {
    const h = makeHarness();

    await expect(h.svc.record(ORG_ID, usageDto(overrides as Partial<PostUsageDto>))).rejects.toMatchObject({
      status: 400,
      message: `${field} must be non-negative`,
    });
    // Rejected before any row is written.
    expect(h.usageEventRepo.save).not.toHaveBeenCalled();
  });

  it('still accepts zero — the guard bounds negatives, not empty usage', async () => {
    const h = makeHarness();

    const result = await h.svc.record(ORG_ID, usageDto({ inputTokens: '0', outputTokens: '0', cacheReadTokens: '0', cacheWriteTokens: '0' }));

    expect(result.replayed).toBe(false);
    expect(h.usageEventRepo.save).toHaveBeenCalledTimes(1);
  });
});

describe('UsageService.record() — Invalid-Date occurredAt guard (roulette 1-5 / TOKSVC-BUG-025)', () => {
  it('rejects an unparseable occurredAt with a field-named 400 instead of a pg-serializer 500', async () => {
    const h = makeHarness();

    await expect(h.svc.record(ORG_ID, usageDto({ occurredAt: 'not-a-date' }))).rejects.toMatchObject({
      status: 400,
      message: 'occurredAt must be a valid ISO-8601 date',
    });
    expect(h.usageEventRepo.save).not.toHaveBeenCalled();
  });

  it('rejects it on the admin path too — backfill freedom is not permission to send garbage', async () => {
    const h = makeHarness();

    // creditCtx present = admin path, which is exempt from the PAST_SKEW bound
    // but must still parse.
    await expect(h.svc.record(ORG_ID, usageDto({ occurredAt: '2026-13-45T99:99:99Z' }), {})).rejects.toMatchObject({
      status: 400,
      message: 'occurredAt must be a valid ISO-8601 date',
    });
  });

  it('accepts a well-formed ISO-8601 occurredAt', async () => {
    const h = makeHarness();

    const result = await h.svc.record(ORG_ID, usageDto({ occurredAt: new Date().toISOString() }));

    expect(result.replayed).toBe(false);
  });
});
