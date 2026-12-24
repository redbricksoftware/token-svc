import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { CreditRateCardStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { DataSource, Repository } from 'typeorm';
import type { CatalogService } from '../../catalog/services/catalog.service.js';
import { CreditRateCard } from '../entities/credit-rate-card.entity.js';
import type { CreditPricingService } from './credit-pricing.service.js';
import { CreditRateCardService } from './credit-rate-card.service.js';

function makeCard(overrides: Partial<CreditRateCard> = {}): CreditRateCard {
  return {
    id: 'rc-1',
    slug: 'std-claude',
    version: '1.0',
    status: CreditRateCardStatusENUM.DRAFT,
    llmSlug: 'anthropic',
    modelSlug: 'claude-sonnet-4',
    inPerCredit: 3000,
    outPerCredit: 600,
    cacheReadPerCredit: 30000,
    cacheWritePerCredit: 2400,
    marginTargetBps: 15000,
    marginFloorBps: 12000,
    computedBlendedMarginBps: null,
    modelPriceIdAtPublish: null,
    rateChangeNote: null,
    publishedAt: null,
    publishedBy: null,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    revision: 1,
    ...overrides,
  };
}

describe('CreditRateCardService', () => {
  function setup() {
    const repo = {
      findOneBy: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn((v: Partial<CreditRateCard>) => makeCard(v)),
      save: jest.fn(async (v: CreditRateCard) => v),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const catalog = {
      resolvePriceAt: jest.fn().mockResolvedValue({
        model: { id: 'm1' },
        price: {
          id: 'price-1',
          inputMicroCentsPerToken: 300n,
          outputMicroCentsPerToken: 1500n,
          cacheReadMicroCentsPerToken: 30n,
          cacheWriteMicroCentsPerToken: 375n,
        },
      }),
    };
    const creditPricing = { currentOrNull: jest.fn().mockResolvedValue(1_350_000n) };
    const ds = {
      transaction: jest.fn(async (fn: (em: unknown) => Promise<unknown>) =>
        fn({ getRepository: () => repo }),
      ),
    };
    const svc = new CreditRateCardService(
      repo as unknown as Repository<CreditRateCard>,
      catalog as unknown as CatalogService,
      creditPricing as unknown as CreditPricingService,
      ds as unknown as DataSource,
    );
    return { svc, repo, catalog, creditPricing };
  }

  it('creates a DRAFT and rejects duplicate slug+version', async () => {
    const { svc, repo } = setup();
    repo.findOneBy.mockResolvedValueOnce(null);
    const created = await svc.createDraft({
      slug: 'std-claude',
      version: '1.0',
      llmSlug: 'anthropic',
      modelSlug: 'claude-sonnet-4',
      inPerCredit: 3000,
      outPerCredit: 600,
      cacheReadPerCredit: 30000,
      cacheWritePerCredit: 2400,
    });
    expect(created.status).toBe(CreditRateCardStatusENUM.DRAFT);

    repo.findOneBy.mockResolvedValueOnce(makeCard());
    await expect(
      svc.createDraft({
        slug: 'std-claude',
        version: '1.0',
        llmSlug: 'anthropic',
        modelSlug: 'claude-sonnet-4',
        inPerCredit: 3000,
        outPerCredit: 600,
        cacheReadPerCredit: 30000,
        cacheWritePerCredit: 2400,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('enforces revision check on updateDraft and blocks non-DRAFT edits', async () => {
    const { svc, repo } = setup();
    repo.findOneBy.mockResolvedValueOnce(makeCard({ revision: 2 }));
    await expect(svc.updateDraft('rc-1', { expectedRevision: 1, inPerCredit: 2000 })).rejects.toBeInstanceOf(
      ConflictException,
    );

    repo.findOneBy.mockResolvedValueOnce(makeCard({ status: CreditRateCardStatusENUM.PUBLISHED }));
    await expect(svc.updateDraft('rc-1', { expectedRevision: 1, inPerCredit: 2000 })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('publishes admissible DRAFT and retires prior published card with same slug', async () => {
    const { svc, repo } = setup();
    repo.findOne.mockResolvedValueOnce(makeCard());
    const published = await svc.publish('rc-1', { expectedRevision: 1, publishedBy: 'ops' });
    expect(published.status).toBe(CreditRateCardStatusENUM.PUBLISHED);
    expect(published.computedBlendedMarginBps).toBe(15000);
    expect(published.modelPriceIdAtPublish).toBe('price-1');
    expect(repo.update).toHaveBeenCalledWith(
      { slug: 'std-claude', status: CreditRateCardStatusENUM.PUBLISHED },
      { status: CreditRateCardStatusENUM.RETIRED },
    );
  });

  it('rejects publishing when margin floor is breached', async () => {
    const { svc, repo, creditPricing } = setup();
    repo.findOne.mockResolvedValueOnce(makeCard({ marginFloorBps: 18000, marginTargetBps: 20000 }));
    creditPricing.currentOrNull.mockResolvedValueOnce(1_350_000n); // 15000 bps < 18000 bps
    await expect(svc.publish('rc-1', { expectedRevision: 1 })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
  });

  it('resolves published card by slug or by model', async () => {
    const { svc, repo } = setup();
    repo.findOne.mockResolvedValueOnce(makeCard({ status: CreditRateCardStatusENUM.PUBLISHED }));
    await svc.resolvePublished({ slug: 'std-claude', llmSlug: 'anthropic', modelSlug: 'claude-sonnet-4' });
    expect(repo.findOne).toHaveBeenCalledWith({
      where: { slug: 'std-claude', status: CreditRateCardStatusENUM.PUBLISHED },
    });
  });
});
