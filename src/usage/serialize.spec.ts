import { OrgBillingModeENUM, OrgCreditPoolModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { Llm } from '../catalog/entities/llm.entity.js';
import type { Model } from '../catalog/entities/model.entity.js';
import type { Organization } from '../organizations/entities/organization.entity.js';
import type { UsageEvent } from './entities/usage-event.entity.js';
import { serializeUsageEvent } from './serialize.js';

function makeLlm(): Llm {
  return { id: 'llm-1', slug: 'anthropic', displayName: 'Anthropic', createdAt: new Date('2026-01-01T00:00:00.000Z'), updatedAt: new Date('2026-01-01T00:00:00.000Z') };
}

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    id: 'model-1',
    llmId: 'llm-1',
    slug: 'claude-sonnet-4',
    displayName: 'Claude Sonnet 4',
    isActive: true,
    retiredAt: null,
    maxContextTokens: 200_000,
    supportsToolCalling: true,
    supportsStructuredOutput: true,
    supportsStreaming: true,
    supportsVision: true,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    llm: makeLlm(),
    ...overrides,
  };
}

function makeOrganization(overrides: Partial<Organization> = {}): Organization {
  return {
    id: 'org-1',
    name: 'Test Org',
    emailRecipients: [],
    alertWebhookUrl: null,
    alertWebhookSecret: null,
    alertWebhookSecretEnc: null,
    alertEventFilter: null,
    billingWebhookUrl: null,
    billingWebhookSecret: null,
    billingWebhookSecretEnc: null,
    billingExportDayOfMonth: 1,
    currency: 'USD',
    isActive: true,
    parentOrgId: null,
    rootOrgId: 'org-1',
    depth: 0,
    billingMode: OrgBillingModeENUM.INDEPENDENT,
    billingOrgId: 'org-1',
    creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
    creditPoolOrgId: 'org-1',
    erpEntityCode: null,
    costCenterCode: null,
    externalBillingId: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeEvent(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return {
    id: 'evt-1',
    orgId: 'org-1',
    billingOrgId: 'org-1',
    occurredAt: new Date('2026-06-10T00:00:00.000Z'),
    admittedAt: null,
    costMicroCents: null,
    name: 'chat',
    description: null,
    modelId: 'model-1',
    modelPriceId: 'price-1',
    uncataloguedLlm: null,
    uncataloguedModel: null,
    billingExportRunId: null,
    model: makeModel(),
    organization: makeOrganization(),
    inputTokens: 100n,
    outputTokens: 50n,
    cacheWriteTokens: 0n,
    cacheReadTokens: 0n,
    costCents: 10n,
    idempotencyKey: null,
    metadata: null,
    creditsChargedMicro: 0n,
    creditRateCardId: null,
    billable: true,
    waivedReason: null,
    createdAt: new Date('2026-06-10T00:00:00.000Z'),
    ...overrides,
  };
}

describe('serializeUsageEvent', () => {
  it('populates llm, model, currency, and bigint-string fields', () => {
    const out = serializeUsageEvent(makeEvent({ organization: makeOrganization({ currency: 'EUR' }) }));
    expect(out).toMatchObject({
      id: 'evt-1',
      orgId: 'org-1',
      modelId: 'model-1',
      modelPriceId: 'price-1',
      llm: 'anthropic',
      model: 'claude-sonnet-4',
      inputTokens: '100',
      outputTokens: '50',
      costCents: '10',
      currency: 'EUR',
    });
  });

  it('supports uncatalogued models when model relation is absent', () => {
    const out = serializeUsageEvent(makeEvent({ modelId: null, model: undefined, uncataloguedLlm: 'custom', uncataloguedModel: 'my-model', costCents: null }));
    expect(out.llm).toBe('custom');
    expect(out.model).toBe('my-model');
    expect(out.costCents).toBeNull();
  });

  it('throws if organization or model/uncatalogued names are missing', () => {
    expect(() => serializeUsageEvent(makeEvent({ organization: undefined }))).toThrow(/organization/);
    expect(() => serializeUsageEvent(makeEvent({ model: undefined }))).toThrow(/model/);
  });
});
