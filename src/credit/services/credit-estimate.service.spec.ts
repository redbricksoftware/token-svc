import type { CatalogService } from '../../catalog/services/catalog.service.js';
import type { CreditPricingService } from './credit-pricing.service.js';
import type { CreditRateCardService } from './credit-rate-card.service.js';
import { CreditEstimateService } from './credit-estimate.service.js';

describe('CreditEstimateService', () => {
  it('prefers published rate card over peg fallback', async () => {
    const catalog = { resolvePriceAt: jest.fn() };
    const pricing = { currentOrNull: jest.fn() };
    const rateCards = {
      resolvePublished: jest.fn().mockResolvedValue({
        inPerCredit: 1000,
        outPerCredit: 200,
        cacheReadPerCredit: 10000,
        cacheWritePerCredit: 800,
      }),
    };
    const svc = new CreditEstimateService(
      catalog as unknown as CatalogService,
      pricing as unknown as CreditPricingService,
      rateCards as unknown as CreditRateCardService,
    );

    const out = await svc.estimate({
      llm: 'anthropic',
      model: 'claude-sonnet-4',
      estimate: { inputTokens: '1000', outputTokens: '200' },
    });
    expect(out).toEqual({ modelKnown: true, estimatedCreditsMicro: '2000000' });
    expect(catalog.resolvePriceAt).not.toHaveBeenCalled();
  });

  it('falls back to catalog price divided by peg when no rate card is published', async () => {
    const catalog = {
      resolvePriceAt: jest.fn().mockResolvedValue({
        price: {
          inputMicroCentsPerToken: 100n,
          outputMicroCentsPerToken: 500n,
          cacheWriteMicroCentsPerToken: 0n,
          cacheReadMicroCentsPerToken: 0n,
        },
      }),
    };
    const pricing = { currentOrNull: jest.fn().mockResolvedValue(1_000_000n) };
    const rateCards = { resolvePublished: jest.fn().mockResolvedValue(null) };
    const svc = new CreditEstimateService(
      catalog as unknown as CatalogService,
      pricing as unknown as CreditPricingService,
      rateCards as unknown as CreditRateCardService,
    );

    const out = await svc.estimate({
      llm: 'anthropic',
      model: 'claude-sonnet-4',
      estimate: { inputTokens: '1000', outputTokens: '200' },
    });
    // 1000*100 + 200*500 = 200_000 micro-cents / 1_000_000 peg * 1_000_000 = 200_000 micro-credits
    expect(out).toEqual({ modelKnown: true, estimatedCreditsMicro: '200000' });
  });
});
