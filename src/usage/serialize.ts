import type { UsageEvent } from './entities/usage-event.entity.js';

export function serializeUsageEvent(e: UsageEvent, _maskTierServed = false) {
  if (!e.organization) {
    throw new Error(`serializeUsageEvent: usage event ${e.id} is missing its 'organization' relation — the caller must eager-load it`);
  }

  const catalogued = e.model?.llm && { llm: e.model.llm.slug, model: e.model.slug };
  const uncatalogued = e.uncataloguedLlm !== null && e.uncataloguedModel !== null ? { llm: e.uncataloguedLlm, model: e.uncataloguedModel } : undefined;
  const names = catalogued ?? uncatalogued;
  if (!names) {
    throw new Error(`serializeUsageEvent: usage event ${e.id} is missing its 'model'/'model.llm' relation — the caller must eager-load them`);
  }

  return {
    id: e.id,
    orgId: e.orgId,
    occurredAt: e.occurredAt.toISOString(),
    name: e.name,
    description: e.description,
    modelId: e.modelId,
    modelPriceId: e.modelPriceId,
    llm: names.llm,
    model: names.model,
    inputTokens: e.inputTokens.toString(),
    outputTokens: e.outputTokens.toString(),
    cacheWriteTokens: e.cacheWriteTokens.toString(),
    cacheReadTokens: e.cacheReadTokens.toString(),
    costCents: e.costCents?.toString() ?? null,
    currency: e.organization.currency,
    creditsChargedMicro: e.creditsChargedMicro.toString(),
    billable: e.billable,
    waivedReason: e.waivedReason,
    idempotencyKey: e.idempotencyKey,
    metadata: e.metadata,
    createdAt: e.createdAt.toISOString(),
  };
}
