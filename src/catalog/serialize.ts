import { Llm } from './entities/llm.entity.js';
import { ModelPrice } from './entities/model-price.entity.js';
import { Model } from './entities/model.entity.js';

export function serializeLlm(llm: Llm) {
  return {
    id: llm.id,
    slug: llm.slug,
    displayName: llm.displayName,
  };
}

export function serializeModelPrice(price: ModelPrice | null) {
  if (!price) return null;
  return {
    id: price.id,
    modelId: price.modelId,
    inputMicroCentsPerToken: price.inputMicroCentsPerToken.toString(),
    outputMicroCentsPerToken: price.outputMicroCentsPerToken.toString(),
    cacheWriteMicroCentsPerToken: price.cacheWriteMicroCentsPerToken.toString(),
    cacheReadMicroCentsPerToken: price.cacheReadMicroCentsPerToken.toString(),
    // Non-token rates (STT per audio-second, TTS per character). 0 for token models.
    // svc's pricing-cache snapshot reads these to cost STT/TTS run vertices locally.
    audioSecondMicroCents: price.audioSecondMicroCents.toString(),
    charMicroCents: price.charMicroCents.toString(),
    effectiveFrom: price.effectiveFrom,
    effectiveTo: price.effectiveTo,
  };
}

export function serializeModelWithPrice(m: Model & { currentPrice?: ModelPrice | null }) {
  return {
    id: m.id,
    llmId: m.llmId,
    slug: m.slug,
    displayName: m.displayName,
    isActive: m.isActive,
    retiredAt: m.retiredAt,
    maxContextTokens: m.maxContextTokens,
    supportsToolCalling: m.supportsToolCalling,
    supportsStructuredOutput: m.supportsStructuredOutput,
    supportsStreaming: m.supportsStreaming,
    supportsVision: m.supportsVision,
    currentPrice: serializeModelPrice(m.currentPrice ?? null),
    llm: m.llm ? { id: m.llm.id, slug: m.llm.slug, displayName: m.llm.displayName } : null,
  };
}
