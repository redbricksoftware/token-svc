import type { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { DataSource, Repository } from 'typeorm';
import type { CreditReservationService } from '../../credit-policy/services/credit-reservation.service.js';
import type { CatalogService } from '../../catalog/services/catalog.service.js';
import type { CreditBalanceCacheService } from '../../credit/services/credit-balance-cache.service.js';
import type { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import type { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import { getAllPeriodStarts } from '../../shared/period.helpers.js';
import type { PostUsageDto } from '../dto/post-usage.dto.js';
import { UsageEvent } from '../entities/usage-event.entity.js';
import { UsageRollup } from '../entities/usage-rollup.entity.js';
import { UsageService } from './usage.service.js';

const ORG_ID = 'org-1';
// costMicroCents = 500_000_000 => costCents = 500 => with peg = 1_000_000 (1c = 1 credit) => 500 credits = 500_000_000 micro-credits
const EXPECTED_CREDITS_MICRO = 500_000_000n;

function creditDto(overrides: Partial<PostUsageDto> = {}): PostUsageDto {
  return {
    name: 'agent',
    occurredAt: new Date().toISOString(),
    llm: 'anthropic',
    model: 'claude-sonnet-4',
    inputTokens: '1000',
    outputTokens: '0',
    cacheReadTokens: '0',
    cacheWriteTokens: '0',
    ...overrides,
  };
}

function makeHarness(peg: bigint | null = 1_000_000n) {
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
      throw new Error(`unexpected entity: ${String(entity)}`);
    }),
    query: jest.fn().mockResolvedValue([]),
  };
  const ds = { transaction: jest.fn(async (cb: (em: unknown) => Promise<unknown>) => cb(em)) };
  const orgRepo = { findOne: jest.fn().mockResolvedValue({ id: ORG_ID, isActive: true }) };
  const events = { findOne: jest.fn() };
  const catalog = { resolvePriceAt: jest.fn().mockResolvedValue({ model: { id: 'model-1' }, price: { id: 'price-1' } }) };
  const cost = { microCents: jest.fn().mockReturnValue(500_000_000n) };
  const config = { get: jest.fn().mockReturnValue(undefined) };
  const jobs = { add: jest.fn().mockResolvedValue(undefined) };
  const creditBalanceCache = { incrBy: jest.fn().mockResolvedValue(undefined) };
  const creditReservations = { consumeIn: jest.fn().mockResolvedValue({ consumed: false, status: 'noop' }) };
  const creditPricing = { resolveAtOrNull: jest.fn().mockResolvedValue(peg) };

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
    { resolvePublished: jest.fn().mockResolvedValue(null) } as unknown as CreditRateCardService,
  );
  return { svc, usageEventRepo, creditBalanceCache };
}

describe('UsageService.record() — crspent credit-balance-cache increment', () => {
  it('non-replay: converts cost via peg and increments cache once', async () => {
    const h = makeHarness(1_000_000n);
    const dto = creditDto();
    const result = await h.svc.record(ORG_ID, dto, {});
    expect(result.replayed).toBe(false);
    expect(result.event!.creditsChargedMicro).toBe(EXPECTED_CREDITS_MICRO);
    expect(h.creditBalanceCache.incrBy).toHaveBeenCalledWith(ORG_ID, getAllPeriodStarts(new Date(dto.occurredAt)), EXPECTED_CREDITS_MICRO);
  });

  it('waived (billable=false) or no-peg records 0 micro-credits and still updates cache', async () => {
    const h1 = makeHarness(1_000_000n);
    await h1.svc.record(ORG_ID, creditDto(), { billable: false, waivedReason: 'BYO' });
    expect(h1.creditBalanceCache.incrBy).toHaveBeenCalledWith(ORG_ID, expect.any(Object), 0n);

    const h2 = makeHarness(null);
    await h2.svc.record(ORG_ID, creditDto(), {});
    expect(h2.creditBalanceCache.incrBy).toHaveBeenCalledWith(ORG_ID, expect.any(Object), 0n);
  });

  it('replay: does not increment cache', async () => {
    const h = makeHarness(1_000_000n);
    h.usageEventRepo.findOne.mockResolvedValue({ id: 'evt-existing', orgId: ORG_ID, occurredAt: new Date(), creditsChargedMicro: EXPECTED_CREDITS_MICRO });
    const result = await h.svc.record(ORG_ID, creditDto({ idempotencyKey: 'idem-1' }), {});
    expect(result.replayed).toBe(true);
    expect(h.creditBalanceCache.incrBy).not.toHaveBeenCalled();
  });
});
