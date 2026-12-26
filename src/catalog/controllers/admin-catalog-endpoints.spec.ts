import type { CatalogService } from '../services/catalog.service.js';
import { AdminCatalogController } from './admin-catalog.controller.js';

describe('AdminCatalogController (all endpoints)', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const llm = { id: 'l1', slug: 'openai', displayName: 'OpenAI', createdAt: now };
  const model = {
    id: 'm1',
    llmId: 'l1',
    slug: 'gpt-4o',
    displayName: 'GPT-4o',
    maxContextTokens: 128_000,
    supportsToolCalling: true,
    supportsStructuredOutput: true,
    supportsStreaming: true,
    supportsVision: true,
    isActive: true,
    retiredAt: null,
    createdAt: now,
    llm,
  };
  const price = {
    id: 'p1',
    modelId: 'm1',
    inputMicroCentsPerToken: 100n,
    outputMicroCentsPerToken: 200n,
    cacheWriteMicroCentsPerToken: 10n,
    cacheReadMicroCentsPerToken: 5n,
    audioSecondMicroCents: 0n,
    charMicroCents: 0n,
    effectiveFrom: now,
    effectiveTo: null,
  };

  it('creates llms, models, lists price history, and sets prices', async () => {
    const catalog = {
      createLlm: jest.fn().mockResolvedValue(llm),
      createModel: jest.fn().mockResolvedValue(model),
      listPriceHistory: jest.fn().mockResolvedValue({ items: [price], nextCursor: null }),
      setCurrentPrice: jest.fn().mockResolvedValue(price),
    } as unknown as CatalogService;
    const ctrl = new AdminCatalogController(catalog);

    expect((await ctrl.createLlm({ slug: 'openai', displayName: 'OpenAI' })).slug).toBe('openai');
    expect((await ctrl.createModel({ llmSlug: 'openai', slug: 'gpt-4o', displayName: 'GPT-4o' })).slug).toBe('gpt-4o');
    expect((await ctrl.modelPriceHistory('m1')).items).toHaveLength(1);
    const set = await ctrl.setPrice('m1', {
      inputMicroCentsPerToken: '100',
      outputMicroCentsPerToken: '200',
      cacheWriteMicroCentsPerToken: '10',
      cacheReadMicroCentsPerToken: '5',
      audioSecondMicroCents: '7',
      charMicroCents: '3',
    });
    expect(set?.id).toBe('p1');
    expect(catalog.setCurrentPrice).toHaveBeenCalledWith('m1', {
      input: 100n,
      output: 200n,
      cw: 10n,
      cr: 5n,
      audioSec: 7n,
      char: 3n,
    });
  });
});
