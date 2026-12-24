import { Injectable } from '@nestjs/common';
import type { CreditEstimateDTO, CreditEstimateRequestDTO } from '@redbricksoftware/token-svc-shared-dto/token-svc/creditEstimate.dto';
import { CatalogService, UnpricedModelError } from '../../catalog/services/catalog.service.js';
import { CreditPricingService } from './credit-pricing.service.js';
import { MICRO_CREDITS_PER_CREDIT, roundDiv } from '../shared/credit.helpers.js';

@Injectable()
export class CreditEstimateService {
  constructor(
    private readonly catalog: CatalogService,
    private readonly pricing: CreditPricingService,
  ) {}

  async estimate(req: CreditEstimateRequestDTO): Promise<CreditEstimateDTO> {
    let price;
    try {
      const resolved = await this.catalog.resolvePriceAt(req.llm, req.model, new Date());
      price = resolved.price;
    } catch (err) {
      if (err instanceof UnpricedModelError) return { modelKnown: true, estimatedCreditsMicro: null };
      return { modelKnown: false, estimatedCreditsMicro: null };
    }
    if (!price) return { modelKnown: false, estimatedCreditsMicro: null };

    const peg = await this.pricing.currentOrNull();
    if (peg === null || peg <= 0n) return { modelKnown: true, estimatedCreditsMicro: null };

    const toTokens = (v: string | undefined): bigint => (v ? BigInt(v) : 0n);
    const costMicroCents =
      toTokens(req.estimate.inputTokens) * price.inputMicroCentsPerToken +
      toTokens(req.estimate.outputTokens) * price.outputMicroCentsPerToken +
      toTokens(req.estimate.cacheWriteTokens) * price.cacheWriteMicroCentsPerToken +
      toTokens(req.estimate.cacheReadTokens) * price.cacheReadMicroCentsPerToken;

    return {
      modelKnown: true,
      estimatedCreditsMicro: roundDiv(costMicroCents * MICRO_CREDITS_PER_CREDIT, peg).toString(),
    };
  }
}
