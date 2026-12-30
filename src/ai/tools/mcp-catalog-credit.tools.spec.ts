import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { McpContext } from '@nestjs/mcp';
import { CreditRateCardStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { CatalogService } from '../../catalog/services/catalog.service.js';
import type { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import type { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import type { CreditReconService } from '../../credit/services/credit-recon.service.js';
import { McpCatalogCreditTools } from './mcp-catalog-credit.tools.js';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const CARD_ID = '01900000-0000-7000-8000-000000000101';
const MODEL_ID = '01900000-0000-7000-8000-000000000102';

function fakeCtx(actorId = 'apiKey:admin-1'): McpContext {
  return { request: { mcpPrincipal: { actorId } } } as unknown as McpContext;
}

function fakeRateCard(status = CreditRateCardStatusENUM.DRAFT) {
  return {
    id: CARD_ID,
    slug: 'claude-sonnet',
    version: 'v1',
    llmSlug: 'anthropic',
    modelSlug: 'claude-sonnet-4',
    status,
    revision: 1,
    inPerCredit: 1000,
    outPerCredit: 200,
    cacheReadPerCredit: 5000,
    cacheWritePerCredit: 800,
    marginTargetBps: 3000,
    marginFloorBps: 1500,
    rateChangeNote: null,
    publishedAt: null,
    publishedBy: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe('McpCatalogCreditTools', () => {
  const catalog = {
    listLlms: jest.fn(),
    createLlm: jest.fn(),
    listModels: jest.fn(),
    listModelsByLlmSlug: jest.fn(),
    createModel: jest.fn(),
    updateModelCapabilities: jest.fn(),
    listPriceHistory: jest.fn(),
    setCurrentPrice: jest.fn(),
  };
  const pricing = {
    currentOrNull: jest.fn(),
    setPeg: jest.fn(),
  };
  const rateCards = {
    list: jest.fn(),
    getById: jest.fn(),
    createDraft: jest.fn(),
    updateDraft: jest.fn(),
    deleteDraft: jest.fn(),
    marginReadout: jest.fn(),
    publish: jest.fn(),
    retire: jest.fn(),
  };
  const recon = {
    reconcile: jest.fn(),
  };

  let tools: McpCatalogCreditTools;

  beforeEach(() => {
    jest.clearAllMocks();
    tools = new McpCatalogCreditTools(
      catalog as unknown as CatalogService,
      pricing as unknown as CreditPricingService,
      rateCards as unknown as CreditRateCardService,
      recon as unknown as CreditReconService,
    );
  });

  it('getCreditPeg returns peg string or throws NotFoundException when unconfigured', async () => {
    pricing.currentOrNull.mockResolvedValueOnce(10000n).mockResolvedValueOnce(null);
    await expect(tools.getCreditPeg()).resolves.toEqual({ creditValueMicroCents: '10000' });
    await expect(tools.getCreditPeg()).rejects.toBeInstanceOf(NotFoundException);
  });

  it('setCreditPeg supports dryRun without mutating, rejects bad dates, and attributes actor', async () => {
    await expect(
      tools.setCreditPeg({ creditValueMicroCents: '5000', effectiveFrom: 'not-a-date' }, fakeCtx()),
    ).rejects.toBeInstanceOf(BadRequestException);

    pricing.currentOrNull.mockResolvedValue(4000n);
    const preview = await tools.setCreditPeg(
      { creditValueMicroCents: '5000', effectiveFrom: NOW.toISOString(), dryRun: true },
      fakeCtx('user:alice'),
    );
    expect(preview).toEqual({
      dryRun: true,
      currentCreditValueMicroCents: '4000',
      proposedCreditValueMicroCents: '5000',
      effectiveFrom: NOW.toISOString(),
      createdBy: 'user:alice',
    });
    expect(pricing.setPeg).not.toHaveBeenCalled();

    pricing.setPeg.mockResolvedValue({ id: 'p-1', creditValueMicroCents: 5000n, effectiveFrom: NOW });
    const saved = await tools.setCreditPeg(
      { creditValueMicroCents: '5000', effectiveFrom: NOW.toISOString() },
      fakeCtx('user:bob'),
    );
    expect(pricing.setPeg).toHaveBeenCalledWith(5000n, NOW, 'user:bob');
    expect(saved).toMatchObject({ creditValueMicroCents: '5000' });
  });

  it('lists and creates LLMs, models, and updates capabilities', async () => {
    const llm = { id: 'l-1', slug: 'openai', displayName: 'OpenAI', createdAt: NOW };
    catalog.listLlms.mockResolvedValue({ items: [llm], nextCursor: null });
    catalog.createLlm.mockResolvedValue(llm);
    expect((await tools.listLlms()).items).toHaveLength(1);
    await tools.createLlm({ slug: 'openai', displayName: 'OpenAI' });
    expect(catalog.createLlm).toHaveBeenCalledWith('openai', 'OpenAI');

    const modelRow = {
      id: MODEL_ID,
      llmId: 'l-1',
      llm,
      slug: 'gpt-4o-mini',
      displayName: 'GPT-4o Mini',
      maxContextTokens: 128000,
      supportsToolCalling: true,
      supportsStructuredOutput: true,
      supportsStreaming: true,
      supportsVision: true,
      createdAt: NOW,
      price: null,
    };
    catalog.listModels.mockResolvedValue({ items: [modelRow], nextCursor: null });
    catalog.listModelsByLlmSlug.mockResolvedValue({ items: [modelRow], nextCursor: null });
    catalog.createModel.mockResolvedValue(modelRow);
    catalog.updateModelCapabilities.mockResolvedValue({ ok: true });

    await tools.listModels({});
    expect(catalog.listModels).toHaveBeenCalledTimes(1);
    await tools.listModels({ llmSlug: 'openai' });
    expect(catalog.listModelsByLlmSlug).toHaveBeenCalledWith('openai');
    await tools.createModel({ llmSlug: 'openai', slug: 'gpt-4o-mini', displayName: 'GPT-4o Mini' });
    expect(catalog.createModel).toHaveBeenCalledWith('openai', 'gpt-4o-mini', 'GPT-4o Mini', {
      maxContextTokens: 0,
      supportsToolCalling: false,
      supportsStructuredOutput: false,
      supportsStreaming: false,
      supportsVision: false,
    });
    await tools.updateModelCapabilities({
      provider: 'openai',
      modelSlug: 'gpt-4o-mini',
      maxContextTokens: 128000,
      supportsToolCalling: true,
      supportsStructuredOutput: true,
      supportsStreaming: true,
      supportsVision: true,
    });
    expect(catalog.updateModelCapabilities).toHaveBeenCalledTimes(1);
  });

  it('handles model prices with dryRun non-mutation', async () => {
    const price = {
      id: 'pr-1',
      modelId: MODEL_ID,
      inputMicroCentsPerToken: 10n,
      outputMicroCentsPerToken: 20n,
      cacheWriteMicroCentsPerToken: 5n,
      cacheReadMicroCentsPerToken: 2n,
      audioSecondMicroCents: 0n,
      charMicroCents: 0n,
      effectiveFrom: NOW,
      effectiveTo: null,
    };
    // Newest first: one that only begins later, and the one in force until then.
    const LATER = new Date('9999-01-01T00:00:00Z');
    const items = [{ ...price, id: 'pr-2', inputMicroCentsPerToken: 99n, effectiveFrom: LATER }, { ...price, effectiveTo: LATER }];
    catalog.listPriceHistory.mockResolvedValue({ items, nextCursor: null });
    catalog.setCurrentPrice.mockResolvedValue(price);

    expect((await tools.getModelPrices({ modelId: MODEL_ID })).items).toHaveLength(2);
    const preview = await tools.setModelPrice({
      modelId: MODEL_ID,
      inputMicroCentsPerToken: '12',
      outputMicroCentsPerToken: '24',
      cacheWriteMicroCentsPerToken: '6',
      cacheReadMicroCentsPerToken: '3',
      dryRun: true,
    });
    expect(preview).toMatchObject({ dryRun: true, modelId: MODEL_ID, currentPrice: { inputMicroCentsPerToken: '10' } });
    expect(catalog.setCurrentPrice).not.toHaveBeenCalled();

    await tools.setModelPrice({
      modelId: MODEL_ID,
      inputMicroCentsPerToken: '12',
      outputMicroCentsPerToken: '24',
      cacheWriteMicroCentsPerToken: '6',
      cacheReadMicroCentsPerToken: '3',
      audioSecondMicroCents: '7',
      charMicroCents: '1',
    });
    expect(catalog.setCurrentPrice).toHaveBeenCalledWith(MODEL_ID, {
      input: 12n,
      output: 24n,
      cw: 6n,
      cr: 3n,
      audioSec: 7n,
      char: 1n,
    });
  });

  it('manages credit rate cards with dryRun on publish/retire and validates reconciliation dates', async () => {
    const card = fakeRateCard();
    rateCards.list.mockResolvedValue([card]);
    rateCards.getById.mockResolvedValue(card);
    rateCards.createDraft.mockResolvedValue(card);
    rateCards.updateDraft.mockResolvedValue(card);
    rateCards.deleteDraft.mockResolvedValue(undefined);
    rateCards.marginReadout.mockResolvedValue({ bps: 2800 });
    rateCards.publish.mockResolvedValue(fakeRateCard(CreditRateCardStatusENUM.PUBLISHED));
    rateCards.retire.mockResolvedValue(fakeRateCard(CreditRateCardStatusENUM.RETIRED));

    expect((await tools.listCreditRateCards({})).items).toHaveLength(1);
    expect((await tools.getCreditRateCard({ id: CARD_ID })).id).toBe(CARD_ID);
    await tools.createCreditRateCard({
      slug: 'claude-sonnet',
      version: 'v1',
      llmSlug: 'anthropic',
      modelSlug: 'claude-sonnet-4',
      inPerCredit: 1000,
      outPerCredit: 200,
      cacheReadPerCredit: 5000,
      cacheWritePerCredit: 800,
    });
    await tools.updateCreditRateCard({ id: CARD_ID, expectedRevision: 1, inPerCredit: 1100 });
    expect(rateCards.updateDraft).toHaveBeenCalledWith(CARD_ID, { expectedRevision: 1, inPerCredit: 1100 });
    await expect(tools.deleteCreditRateCard({ id: CARD_ID })).resolves.toEqual({ deleted: true, id: CARD_ID });

    const pubPreview = await tools.publishCreditRateCard(
      { id: CARD_ID, expectedRevision: 1, dryRun: true },
      fakeCtx('actor:pub'),
    );
    expect(pubPreview).toMatchObject({ dryRun: true, publishedBy: 'actor:pub', marginReadout: { bps: 2800 } });
    expect(rateCards.publish).not.toHaveBeenCalled();

    await tools.publishCreditRateCard({ id: CARD_ID, expectedRevision: 1 }, fakeCtx('actor:pub'));
    expect(rateCards.publish).toHaveBeenCalledWith(CARD_ID, { expectedRevision: 1, publishedBy: 'actor:pub' });

    const retPreview = await tools.retireCreditRateCard({ id: CARD_ID, dryRun: true });
    expect(retPreview).toMatchObject({ dryRun: true, proposedStatus: CreditRateCardStatusENUM.RETIRED });
    expect(rateCards.retire).not.toHaveBeenCalled();
    await tools.retireCreditRateCard({ id: CARD_ID });
    expect(rateCards.retire).toHaveBeenCalledWith(CARD_ID);

    await expect(
      tools.creditReconciliation({ from: '2026-12-02T00:00:00Z', to: '2026-12-01T00:00:00Z' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    recon.reconcile.mockResolvedValue({ rows: [] });
    await expect(
      tools.creditReconciliation({ from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }),
    ).resolves.toEqual({ rows: [] });
  });
});
