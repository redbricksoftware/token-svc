import { Injectable } from '@nestjs/common';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { microCentsFromUsage, NonTokenUnits, TokenCounts } from '../../shared/money.helpers.js';

@Injectable()
export class CostService {
  /**
   * Cost in micro-cents for `tokens` (and optional non-token `units` for
   * STT/TTS) priced by `price`. The per-second / per-character rates default to
   * 0 for ordinary token models, so omitting `units` is equivalent to the old
   * token-only behavior.
   */
  microCents(price: ModelPrice, tokens: TokenCounts, units?: NonTokenUnits): bigint {
    return microCentsFromUsage(
      tokens,
      {
        inputMicroCentsPerToken: price.inputMicroCentsPerToken,
        outputMicroCentsPerToken: price.outputMicroCentsPerToken,
        cacheWriteMicroCentsPerToken: price.cacheWriteMicroCentsPerToken,
        cacheReadMicroCentsPerToken: price.cacheReadMicroCentsPerToken,
        audioSecondMicroCents: price.audioSecondMicroCents,
        charMicroCents: price.charMicroCents,
      },
      units,
    );
  }
}
