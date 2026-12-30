import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Llm } from '../entities/llm.entity.js';
import { Model } from '../entities/model.entity.js';
import { ModelPrice } from '../entities/model-price.entity.js';
import { CatalogService } from './catalog.service.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';

jest.setTimeout(180_000);

describe('CatalogService (int)', () => {
  let infra: { databaseUrl: string; redisUrl: string };
  let svc: CatalogService;
  let ds: DataSource;

  beforeAll(async () => {
    infra = await acquireIntInfra();
    const moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: infra.databaseUrl,
          entities: [Llm, Model, ModelPrice],
          migrations: MIGRATIONS,
          migrationsRun: false,
          synchronize: false,
        }),
        TypeOrmModule.forFeature([Llm, Model, ModelPrice]),
      ],
      providers: [CatalogService],
    }).compile();
    svc = moduleRef.get(CatalogService);
    ds = moduleRef.get(DataSource);
    await ds.runMigrations({ transaction: 'each' });
  });

  afterAll(async () => {
    await ds.destroy();
  });

  it('seed produced models with current prices across the seeded LLMs', async () => {
    const { items: llms, nextCursor: llmsCursor } = await svc.listLlms();
    expect(llmsCursor).toBeNull();
    expect(llms.length).toBeGreaterThanOrEqual(3);
    const { items: anthropicModels, nextCursor: anthropicCursor } = await svc.listModelsByLlmSlug('anthropic');
    expect(anthropicCursor).toBeNull();
    // 1781180000000-current-model-catalog leaves the four current Claude models.
    expect(anthropicModels.map((m) => m.slug).sort()).toEqual(['claude-fable-5-2', 'claude-haiku-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6']);
    expect(anthropicModels.every((m) => m.currentPrice !== null)).toBe(true);

    // 4 chat models, 3 for embeddings, 3 for speech to text and 2 for text to speech.
    const { items: openaiModels } = await svc.listModelsByLlmSlug('openai');
    expect(openaiModels.length).toBe(12);
    expect(openaiModels.every((m) => m.currentPrice !== null)).toBe(true);
    const sol = openaiModels.find((m) => m.slug === 'gpt-6.2-sol');
    expect(sol?.currentPrice?.inputMicroCentsPerToken).toBe(200n);
    expect(sol?.currentPrice?.cacheReadMicroCentsPerToken).toBe(10n);
    expect(sol?.currentPrice?.cacheWriteMicroCentsPerToken).toBe(250n);
  });

  it('resolvePriceAt returns the seeded current price', async () => {
    const { model, price } = await svc.resolvePriceAt('anthropic', 'claude-sonnet-5-6', new Date());
    expect(model.slug).toBe('claude-sonnet-5-6');
    expect(price.inputMicroCentsPerToken).toBe(200n);
    expect(price.effectiveTo).toBeNull();
  });

  it('setCurrentPrice closes prior and the price history is preserved', async () => {
    const { model: oldModel, price: oldPrice } = await svc.resolvePriceAt('anthropic', 'claude-sonnet-5-6', new Date());

    // Snapshot the "before" instant for the historical lookup test.
    // beforeChange is after the seed effective_from but before setCurrentPrice runs.
    const beforeChange = new Date();
    // Small pause so setCurrentPrice's "now" is strictly after beforeChange.
    await new Promise((r) => setTimeout(r, 50));

    await svc.setCurrentPrice(oldModel.id, { input: 999n, output: 4444n, cw: 222n, cr: 11n });

    const { price: newPrice } = await svc.resolvePriceAt('anthropic', 'claude-sonnet-5-6', new Date());
    expect(newPrice.id).not.toBe(oldPrice.id);
    expect(newPrice.inputMicroCentsPerToken).toBe(999n);
    expect(newPrice.effectiveTo).toBeNull();

    const { price: historicalPrice } = await svc.resolvePriceAt('anthropic', 'claude-sonnet-5-6', beforeChange);
    expect(historicalPrice.id).toBe(oldPrice.id);
    expect(historicalPrice.inputMicroCentsPerToken).toBe(200n);
  });

  it('prices usage from before the model came into the catalog at its first price (014-03)', async () => {
    const [{ id: llmId }] = await ds.query<Array<{ id: string }>>(`SELECT id FROM llms WHERE slug = 'anthropic'`);
    const [{ id }] = await ds.query<Array<{ id: string }>>(`INSERT INTO models (llm_id, slug, display_name) VALUES ($1, 'late-model', 'Late model') RETURNING id`, [llmId]);
    const early = new Date(Date.now() - 86_400_000);
    await expect(svc.resolvePriceAt('anthropic', 'late-model', early)).rejects.toThrow(/No active price/);
    const first = await svc.setCurrentPrice(id, { input: 7n, output: 8n, cw: 0n, cr: 0n });
    await new Promise((r) => setTimeout(r, 5));
    const second = await svc.setCurrentPrice(id, { input: 9n, output: 9n, cw: 0n, cr: 0n });

    expect((await svc.resolvePriceAt('anthropic', 'late-model', early)).price.id).toBe(first.id);
    expect((await svc.resolvePriceAt('anthropic', 'late-model', new Date())).price.id).toBe(second.id);

    // A gap between two prices is not the time before the first one.
    await ds.query(`UPDATE model_prices SET effective_from = effective_from - interval '2 hours', effective_to = effective_to - interval '2 hours' WHERE id = $1`, [first.id]);
    await expect(svc.resolvePriceAt('anthropic', 'late-model', new Date(Date.now() - 3_600_000))).rejects.toThrow(/No active price/);
  });

  it('resolvePriceAt rejects unknown model', async () => {
    await expect(svc.resolvePriceAt('anthropic', 'no-such-model', new Date())).rejects.toThrow(/Unknown model/);
  });

  it('resolvePriceAt rejects unknown llm', async () => {
    await expect(svc.resolvePriceAt('mystery', 'whatever', new Date())).rejects.toThrow(/Unknown LLM/);
  });

  // roulette 2026-07-10-cat-1: resolvePriceAt is a point-in-time function, so a
  // model that has since been RETIRED (isActive=false) must still price usage
  // that occurred while it was live — otherwise late-arriving billable usage for
  // a retired model is dropped with a 400 at usage.service.record().
  describe('retired (isActive=false) model still prices historically (cat-1)', () => {
    it('cold cache: resolves the current price for a model retired before any lookup (does not throw)', async () => {
      await svc.createLlm('test-llm-retired-cold', 'Retired Cold');
      const model = await svc.createModel('test-llm-retired-cold', 'test-model-retired-cold', 'Retired Cold');
      await svc.setCurrentPrice(model.id, { input: 300n, output: 1500n, cw: 30n, cr: 15n });
      // Retire the model BEFORE any resolvePriceAt call for its slug → guaranteed cold miss.
      await ds.getRepository(Model).update({ id: model.id }, { isActive: false, retiredAt: new Date() });

      const { model: m, price } = await svc.resolvePriceAt('test-llm-retired-cold', 'test-model-retired-cold', new Date());
      expect(m.isActive).toBe(false);
      expect(price.inputMicroCentsPerToken).toBe(300n);
      expect(price.effectiveTo).toBeNull();
    });

    it('warm cache: a model retired after being priced still returns its cached current price within TTL', async () => {
      await svc.createLlm('test-llm-retired-warm', 'Retired Warm');
      const model = await svc.createModel('test-llm-retired-warm', 'test-model-retired-warm', 'Retired Warm');
      await svc.setCurrentPrice(model.id, { input: 700n, output: 800n, cw: 20n, cr: 10n });
      // Warm the cache while still active.
      const first = await svc.resolvePriceAt('test-llm-retired-warm', 'test-model-retired-warm', new Date());
      expect(first.price.inputMicroCentsPerToken).toBe(700n);
      // Retire it, then resolve again within the 30s TTL → cache-hit path.
      await ds.getRepository(Model).update({ id: model.id }, { isActive: false, retiredAt: new Date() });
      const second = await svc.resolvePriceAt('test-llm-retired-warm', 'test-model-retired-warm', new Date());
      expect(second.price.inputMicroCentsPerToken).toBe(700n);
    });
  });

  describe('listPriceHistory', () => {
    it('returns 1-element envelope for a model with one active price', async () => {
      // Use google/gemini-2.5-pro — single seeded price. (The dashed
      // gemini-2-5-pro was retired in 1780400000000 in favour of this
      // correctly-dotted slug, so its price row is now closed.)
      const { items: models } = await svc.listModelsByLlmSlug('google');
      const gemini = models.find((m) => m.slug === 'gemini-2.5-pro');
      expect(gemini).toBeDefined();

      const { items: rows, nextCursor } = await svc.listPriceHistory(gemini!.id);
      expect(nextCursor).toBeNull();
      expect(rows.length).toBe(1);
      expect(rows[0].effectiveTo).toBeNull();
    });

    it('returns 2 rows ordered newest-first after a price update, closed row has effectiveTo set', async () => {
      // Use a fresh model so the test is isolated from the seeded data
      await svc.createLlm('test-llm-history', 'Test LLM History');
      const model = await svc.createModel('test-llm-history', 'test-model-history', 'Test Model History');

      await svc.setCurrentPrice(model.id, { input: 100n, output: 200n, cw: 10n, cr: 5n });
      // Small pause so the second price has a distinct effectiveFrom
      await new Promise((r) => setTimeout(r, 50));
      await svc.setCurrentPrice(model.id, { input: 150n, output: 250n, cw: 15n, cr: 7n });

      const { items: rows, nextCursor } = await svc.listPriceHistory(model.id);
      expect(nextCursor).toBeNull();
      expect(rows.length).toBe(2);
      // Newest first — the active row comes first
      expect(rows[0].inputMicroCentsPerToken).toBe(150n);
      expect(rows[0].effectiveTo).toBeNull();
      // Closed row is second
      expect(rows[1].inputMicroCentsPerToken).toBe(100n);
      expect(rows[1].effectiveTo).not.toBeNull();
      // Ordered newest-first by effectiveFrom
      expect(rows[0].effectiveFrom.getTime()).toBeGreaterThan(rows[1].effectiveFrom.getTime());
    });
  });

  describe('price validation', () => {
    let testModelId: string;

    beforeAll(async () => {
      await svc.createLlm('test-llm-validation', 'Test LLM Validation');
      const model = await svc.createModel('test-llm-validation', 'test-model-validation', 'Test Model Validation');
      testModelId = model.id;
    });

    it('rejects negative input price', async () => {
      await expect(svc.setCurrentPrice(testModelId, { input: -1n, output: 0n, cw: 0n, cr: 0n })).rejects.toThrow(/non-negative/);
    });

    it('rejects negative output price', async () => {
      await expect(svc.setCurrentPrice(testModelId, { input: 0n, output: -1n, cw: 0n, cr: 0n })).rejects.toThrow(/non-negative/);
    });

    it('rejects negative cache-write price', async () => {
      await expect(svc.setCurrentPrice(testModelId, { input: 0n, output: 0n, cw: -1n, cr: 0n })).rejects.toThrow(/non-negative/);
    });

    it('rejects negative cache-read price', async () => {
      await expect(svc.setCurrentPrice(testModelId, { input: 0n, output: 0n, cw: 0n, cr: -1n })).rejects.toThrow(/non-negative/);
    });

    it('accepts zero prices (free model semantics)', async () => {
      await expect(svc.setCurrentPrice(testModelId, { input: 0n, output: 0n, cw: 0n, cr: 0n })).resolves.toBeDefined();
    });
  });

  describe('conflict handling', () => {
    it('createLlm throws ConflictException on duplicate slug', async () => {
      await svc.createLlm('test-llm-conflict', 'Test LLM Conflict');
      await expect(svc.createLlm('test-llm-conflict', 'Duplicate')).rejects.toThrow(/already exists/);
    });

    it('createModel throws ConflictException on duplicate slug within the same LLM', async () => {
      await svc.createLlm('test-llm-model-conflict', 'Test LLM Model Conflict');
      await svc.createModel('test-llm-model-conflict', 'test-model-conflict', 'Test');
      await expect(svc.createModel('test-llm-model-conflict', 'test-model-conflict', 'Duplicate')).rejects.toThrow(/already exists/);
    });
  });
});
