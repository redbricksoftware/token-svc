import { BadRequestException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { DataSource, Repository } from 'typeorm';
import type { CatalogService } from '../../catalog/services/catalog.service.js';
import type { CreditReservationService } from '../../credit-policy/services/credit-reservation.service.js';
import type { CreditBalanceCacheService } from '../../credit/services/credit-balance-cache.service.js';
import type { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import type { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { PostUsageDto } from '../dto/post-usage.dto.js';
import { UsageEvent } from '../entities/usage-event.entity.js';
import { UsageRollup } from '../entities/usage-rollup.entity.js';
import { UsageService } from './usage.service.js';

const ORG_ID = 'org-1';

function makeDto(overrides: Partial<PostUsageDto> = {}): PostUsageDto {
  return {
    name: 'agent-run',
    occurredAt: new Date().toISOString(),
    llm: 'anthropic',
    model: 'claude-sonnet-4',
    inputTokens: '3000',
    outputTokens: '600',
    ...overrides,
  };
}

function makeHarness(args: {
  rateCard?: unknown;
  peg?: bigint | null;
  costMicroCents?: bigint | null;
}) {
  const saved: Array<Partial<UsageEvent>> = [];
  const usageEventRepo = {
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((v: Partial<UsageEvent>) => v),
    save: jest.fn(async (v: Partial<UsageEvent>) => {
      saved.push(v);
      return { id: 'evt-1', ...v };
    }),
  };
  const rollupRepo = { find: jest.fn().mockResolvedValue([]) };
  const em = {
    query: jest.fn().mockResolvedValue([]),
    getRepository: jest.fn((target: unknown) => {
      if (target === UsageEvent) return usageEventRepo;
      if (target === UsageRollup) return rollupRepo;
      throw new Error(`unexpected repository: ${String(target)}`);
    }),
  };
  const ds = { transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)) };
  const orgRepo = { findOne: jest.fn().mockResolvedValue({ id: ORG_ID, isActive: true }) };
  const events = { findOne: jest.fn().mockResolvedValue(null) };
  const catalog = {
    resolvePriceAt: jest.fn().mockResolvedValue({ model: { id: 'model-1' }, price: { id: 'price-1' } }),
  };
  const cost = { microCents: jest.fn().mockReturnValue(args.costMicroCents ?? 100_000_000n) };
  const config = { get: jest.fn().mockReturnValue(undefined) };
  const jobs = { add: jest.fn().mockResolvedValue(undefined) };
  const creditBalanceCache = { incrBy: jest.fn().mockResolvedValue(undefined) };
  const creditReservations = { consumeIn: jest.fn() };
  const creditPricing = { resolveAtOrNull: jest.fn().mockResolvedValue(args.peg ?? 1_000_000n) };
  const rateCards = { resolvePublished: jest.fn().mockResolvedValue(args.rateCard ?? null) };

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
    creditPricing as unknown as CreditPricingService,
    rateCards as unknown as CreditRateCardService,
  );
  return { svc, saved, creditPricing, rateCards };
}

describe('UsageService.record — credit rate card integration', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses published rate card ratios and persists creditRateCardId', async () => {
    const h = makeHarness({
      rateCard: {
        id: 'rc-123',
        inPerCredit: 3000,
        outPerCredit: 600,
        cacheReadPerCredit: 30000,
        cacheWritePerCredit: 2400,
      },
    });
    const res = await h.svc.record(ORG_ID, makeDto(), {});
    expect(res.event?.creditsChargedMicro).toBe(2_000_000n); // 3000/3000 + 600/600 = 2 credits
    expect(h.saved[0]?.creditRateCardId).toBe('rc-123');
    expect(h.creditPricing.resolveAtOrNull).not.toHaveBeenCalled();
  });

  it('throws BadRequestException when explicit rateCardSlug has no published card', async () => {
    const h = makeHarness({ rateCard: null });
    await expect(
      h.svc.record(ORG_ID, makeDto({ rateCardSlug: 'missing-card' }), {}),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(h.saved).toHaveLength(0);
  });

  it('falls back to catalog costCents divided by peg when no rate card matches', async () => {
    const h = makeHarness({ rateCard: null, costMicroCents: 500_000_000n, peg: 1_000_000n });
    const res = await h.svc.record(ORG_ID, makeDto(), {});
    expect(res.event?.creditsChargedMicro).toBe(500_000_000n);
    expect(h.saved[0]?.creditRateCardId).toBeNull();
    expect(h.creditPricing.resolveAtOrNull).toHaveBeenCalled();
  });
});
