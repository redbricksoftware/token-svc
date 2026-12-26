/**
 * CatalogService unit tests (no DB).
 *
 * Uses manual mocks for Repository<T> and DataSource so tests are
 * deterministic and do not require a running Postgres instance.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, type ObjectLiteral, type Repository } from 'typeorm';
import { Llm } from '../entities/llm.entity.js';
import { Model } from '../entities/model.entity.js';
import { ModelPrice } from '../entities/model-price.entity.js';
import { CatalogService } from './catalog.service.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRepo<T extends ObjectLiteral>(): jest.Mocked<Repository<T>> {
  return {
    find: jest.fn(),
    findOne: jest.fn(),
    save: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  } as unknown as jest.Mocked<Repository<T>>;
}

/** Build a Postgres-style unique-violation error (code 23505). */
function pgUniqueViolation(constraint = 'one_current_per_model') {
  const err = new Error('duplicate key value violates unique constraint') as Error & { code: string; constraint: string };
  err.code = '23505';
  err.constraint = constraint;
  return err;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CatalogService (unit)', () => {
  let svc: CatalogService;
  let llmRepo: jest.Mocked<Repository<Llm>>;
  let modelRepo: jest.Mocked<Repository<Model>>;
  let priceRepo: jest.Mocked<Repository<ModelPrice>>;
  let transactionMock: jest.Mock;

  beforeEach(async () => {
    llmRepo = makeRepo<Llm>();
    modelRepo = makeRepo<Model>();
    priceRepo = makeRepo<ModelPrice>();
    transactionMock = jest.fn();

    const ds = { transaction: transactionMock } as unknown as DataSource;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CatalogService,
        { provide: getRepositoryToken(Llm), useValue: llmRepo },
        { provide: getRepositoryToken(Model), useValue: modelRepo },
        { provide: getRepositoryToken(ModelPrice), useValue: priceRepo },
        { provide: DataSource, useValue: ds },
      ],
    }).compile();

    svc = module.get(CatalogService);
  });

  // -------------------------------------------------------------------------
  // BOC-8: setCurrentPrice conflict handling (deterministic, no timing races)
  // -------------------------------------------------------------------------

  describe('setCurrentPrice — conflict handling (BOC-8)', () => {
    const modelId = '00000000-0000-0000-0000-000000000001';
    const validRates = { input: 300n, output: 1500n, cw: 37n, cr: 30n };

    it('throws ConflictException when transaction rejects with 23505 on model_prices_one_current_per_model', async () => {
      transactionMock.mockRejectedValue(pgUniqueViolation('model_prices_one_current_per_model'));

      await expect(svc.setCurrentPrice(modelId, validRates)).rejects.toThrow(ConflictException);
    });

    it('propagates the ConflictException message correctly', async () => {
      transactionMock.mockRejectedValue(pgUniqueViolation('model_prices_one_current_per_model'));

      await expect(svc.setCurrentPrice(modelId, validRates)).rejects.toThrow(/concurrent update detected/);
    });

    it('re-throws a 23505 on a DIFFERENT constraint unchanged (not mapped to ConflictException)', async () => {
      // A violation on an unrelated constraint (e.g. a future FK index) must
      // not be silently rebranded as a "concurrent update detected" 409.
      transactionMock.mockRejectedValue(pgUniqueViolation('some_other_unrelated_constraint'));

      await expect(svc.setCurrentPrice(modelId, validRates)).rejects.not.toThrow(ConflictException);
      await expect(svc.setCurrentPrice(modelId, validRates)).rejects.toThrow(/duplicate key/);
    });

    it('re-throws non-unique-violation errors unchanged', async () => {
      const connectionErr = new Error('Connection refused');
      transactionMock.mockRejectedValue(connectionErr);

      await expect(svc.setCurrentPrice(modelId, validRates)).rejects.toThrow('Connection refused');
      await expect(svc.setCurrentPrice(modelId, validRates)).rejects.not.toThrow(ConflictException);
    });

    it('throws BadRequestException before entering the transaction when any rate is negative', async () => {
      await expect(svc.setCurrentPrice(modelId, { input: -1n, output: 0n, cw: 0n, cr: 0n })).rejects.toThrow(/non-negative/);
      // Transaction must never have been called
      expect(transactionMock).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the FOR UPDATE SELECT returns no rows (unknown modelId)', async () => {
      // Simulate the inner transaction callback: em.query returns [] (model not found).
      transactionMock.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => {
        const emMock = { query: jest.fn().mockResolvedValue([]) };
        return cb(emMock);
      });

      await expect(svc.setCurrentPrice(modelId, validRates)).rejects.toThrow(NotFoundException);
      await expect(svc.setCurrentPrice(modelId, validRates)).rejects.toThrow(/not found/);
    });
  });

  // -------------------------------------------------------------------------
  // createLlm / createModel conflict handling (BOC-7)
  // -------------------------------------------------------------------------

  describe('createLlm — conflict handling (BOC-7)', () => {
    it('throws ConflictException when save rejects with 23505 on llms_slug_key', async () => {
      llmRepo.create.mockReturnValue({} as Llm);
      llmRepo.save.mockRejectedValue(pgUniqueViolation('llms_slug_key'));

      await expect(svc.createLlm('duplicate-slug', 'Duplicate')).rejects.toThrow(ConflictException);
    });

    it('re-throws a 23505 on a DIFFERENT constraint unchanged (not mapped to ConflictException)', async () => {
      llmRepo.create.mockReturnValue({} as Llm);
      llmRepo.save.mockRejectedValue(pgUniqueViolation('some_other_constraint'));

      await expect(svc.createLlm('slug', 'Name')).rejects.not.toThrow(ConflictException);
      await expect(svc.createLlm('slug', 'Name')).rejects.toThrow(/duplicate key/);
    });

    it('re-throws non-unique-violation errors from save', async () => {
      llmRepo.create.mockReturnValue({} as Llm);
      llmRepo.save.mockRejectedValue(new Error('disk full'));

      await expect(svc.createLlm('slug', 'Name')).rejects.toThrow('disk full');
    });
  });

  describe('createModel — conflict handling (BOC-7)', () => {
    it('throws ConflictException when save rejects with 23505 on models_llm_id_slug_key', async () => {
      llmRepo.findOne.mockResolvedValue({ id: 'llm-id', slug: 'anthropic' } as Llm);
      modelRepo.create.mockReturnValue({} as Model);
      modelRepo.save.mockRejectedValue(pgUniqueViolation('models_llm_id_slug_key'));

      await expect(svc.createModel('anthropic', 'duplicate-slug', 'Duplicate')).rejects.toThrow(ConflictException);
    });

    it('re-throws a 23505 on a DIFFERENT constraint unchanged (not mapped to ConflictException)', async () => {
      llmRepo.findOne.mockResolvedValue({ id: 'llm-id', slug: 'anthropic' } as Llm);
      modelRepo.create.mockReturnValue({} as Model);
      modelRepo.save.mockRejectedValue(pgUniqueViolation('some_other_constraint'));

      await expect(svc.createModel('anthropic', 'slug', 'Name')).rejects.not.toThrow(ConflictException);
      await expect(svc.createModel('anthropic', 'slug', 'Name')).rejects.toThrow(/duplicate key/);
    });

    it('re-throws non-unique-violation errors from save', async () => {
      llmRepo.findOne.mockResolvedValue({ id: 'llm-id', slug: 'anthropic' } as Llm);
      modelRepo.create.mockReturnValue({} as Model);
      modelRepo.save.mockRejectedValue(new Error('serialization failure'));

      await expect(svc.createModel('anthropic', 'slug', 'Name')).rejects.toThrow('serialization failure');
    });
  });

  // ---------------------------------------------------------------------------
  // updateModelCapabilities — write-landed assertion (roulette 2026-07-10-cat-3)
  // ---------------------------------------------------------------------------
  describe('updateModelCapabilities — affected-rows assertion', () => {
    const llm = { id: 'llm-1', slug: 'anthropic' } as Llm;
    const model = { id: 'model-1', slug: 'claude-sonnet-4-6' } as Model;
    const caps = {
      maxContextTokens: 128_000,
      supportsToolCalling: true,
      supportsStructuredOutput: true,
      supportsStreaming: false,
      supportsVision: true,
    };

    it('throws NotFoundException when the update matched 0 rows (row vanished after findModelOrThrow)', async () => {
      llmRepo.findOne.mockResolvedValue(llm);
      modelRepo.findOne.mockResolvedValue(model);
      // TOCTOU: findModelOrThrow saw the row, but the UPDATE matched nothing.
      modelRepo.update.mockResolvedValue({ affected: 0, raw: [], generatedMaps: [] });

      await expect(svc.updateModelCapabilities('anthropic', 'claude-sonnet-4-6', caps)).rejects.toThrow(NotFoundException);
      await expect(svc.updateModelCapabilities('anthropic', 'claude-sonnet-4-6', caps)).rejects.toThrow(/not found/i);
    });

    it('returns the caps when the update matched 1 row', async () => {
      llmRepo.findOne.mockResolvedValue(llm);
      modelRepo.findOne.mockResolvedValue(model);
      modelRepo.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });

      await expect(svc.updateModelCapabilities('anthropic', 'claude-sonnet-4-6', caps)).resolves.toEqual(caps);
    });

    it('does NOT throw when the driver leaves affected undefined (only a genuine 0 is a no-op)', async () => {
      llmRepo.findOne.mockResolvedValue(llm);
      modelRepo.findOne.mockResolvedValue(model);
      modelRepo.update.mockResolvedValue({ affected: undefined, raw: [], generatedMaps: [] });

      await expect(svc.updateModelCapabilities('anthropic', 'claude-sonnet-4-6', caps)).resolves.toEqual(caps);
    });
  });

  // ---------------------------------------------------------------------------
  // TOKSVC-PERF-013: resolvePriceAt's short-TTL current-price cache.
  // ---------------------------------------------------------------------------
  describe('resolvePriceAt — price cache (TOKSVC-PERF-013)', () => {
    const llm = { id: 'llm-1', slug: 'anthropic' } as Llm;
    const model = { id: 'model-1', slug: 'claude-sonnet-4-6', isActive: true } as Model;
    const currentPrice = { id: 'price-1', modelId: 'model-1', effectiveFrom: new Date('2026-01-01T00:00:00Z'), effectiveTo: null } as unknown as ModelPrice;

    function mockQueryBuilder(price: ModelPrice | null): jest.Mock {
      const getOne = jest.fn().mockResolvedValue(price);
      const qb = { where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), getOne };
      (priceRepo.createQueryBuilder as unknown as jest.Mock) = jest.fn().mockReturnValue(qb);
      return getOne;
    }

    it('a second resolvePriceAt call for the same CURRENT price skips the DB entirely', async () => {
      llmRepo.findOne.mockResolvedValue(llm);
      modelRepo.findOne.mockResolvedValue(model);
      const getOne = mockQueryBuilder(currentPrice);

      const first = await svc.resolvePriceAt('anthropic', 'claude-sonnet-4-6', new Date());
      expect(first.price).toBe(currentPrice);
      expect(getOne).toHaveBeenCalledTimes(1);
      // .mock.calls.length (not the bare method reference) — passing a class-typed
      // method to expect() unbound trips @typescript-eslint/unbound-method.
      expect(llmRepo.findOne.mock.calls.length).toBe(1);

      const second = await svc.resolvePriceAt('anthropic', 'claude-sonnet-4-6', new Date());
      expect(second.price).toBe(currentPrice);
      // Cache hit — no additional DB round-trips of any kind.
      expect(getOne).toHaveBeenCalledTimes(1);
      expect(llmRepo.findOne.mock.calls.length).toBe(1);
      expect(modelRepo.findOne.mock.calls.length).toBe(1);
    });

    it('a HISTORICAL price (effectiveTo set) is never cached — every call hits the DB', async () => {
      const historicalPrice = { ...currentPrice, effectiveTo: new Date('2026-02-01T00:00:00Z') } as ModelPrice;
      llmRepo.findOne.mockResolvedValue(llm);
      modelRepo.findOne.mockResolvedValue(model);
      const getOne = mockQueryBuilder(historicalPrice);

      const at = new Date('2026-01-15T00:00:00Z');
      await svc.resolvePriceAt('anthropic', 'claude-sonnet-4-6', at);
      await svc.resolvePriceAt('anthropic', 'claude-sonnet-4-6', at);

      expect(getOne).toHaveBeenCalledTimes(2);
    });

    it('setCurrentPrice invalidates the cache — a subsequent resolvePriceAt re-hits the DB', async () => {
      llmRepo.findOne.mockResolvedValue(llm);
      modelRepo.findOne.mockResolvedValue(model);
      const getOne = mockQueryBuilder(currentPrice);

      await svc.resolvePriceAt('anthropic', 'claude-sonnet-4-6', new Date());
      expect(getOne).toHaveBeenCalledTimes(1);

      transactionMock.mockResolvedValue({ ...currentPrice, id: 'price-2' });
      await svc.setCurrentPrice(model.id, { input: 1n, output: 1n, cw: 0n, cr: 0n });

      await svc.resolvePriceAt('anthropic', 'claude-sonnet-4-6', new Date());
      expect(getOne).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------------------
  // resolvePriceAt is point-in-time — a now-inactive (retired) model must still
  // price historical usage. The old `!model.isActive` throw was a current-state
  // gate that dropped late billable usage for retired models (roulette cat-1).
  // ---------------------------------------------------------------------------
  describe('resolvePriceAt — retired (isActive=false) model still prices (roulette 2026-07-10-cat-1)', () => {
    const llm = { id: 'llm-1', slug: 'anthropic' } as Llm;
    const inactiveModel = { id: 'model-x', slug: 'claude-retired', isActive: false } as Model;
    const price = { id: 'price-x', modelId: 'model-x', effectiveFrom: new Date('2026-01-01T00:00:00Z'), effectiveTo: null } as unknown as ModelPrice;

    function mockQueryBuilder(p: ModelPrice | null): jest.Mock {
      const getOne = jest.fn().mockResolvedValue(p);
      const qb = { where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), getOne };
      (priceRepo.createQueryBuilder as unknown as jest.Mock) = jest.fn().mockReturnValue(qb);
      return getOne;
    }

    it('cold cache miss: resolves the price for an inactive model instead of throwing', async () => {
      llmRepo.findOne.mockResolvedValue(llm);
      modelRepo.findOne.mockResolvedValue(inactiveModel);
      const getOne = mockQueryBuilder(price);

      const resolved = await svc.resolvePriceAt('anthropic', 'claude-retired', new Date());
      expect(resolved.model.isActive).toBe(false);
      expect(resolved.price).toBe(price);
      expect(getOne).toHaveBeenCalledTimes(1); // reached the price query, was not short-circuited by an inactive gate
    });
  });

  describe('CatalogService list/lookup/capability helpers', () => {
    it('lists llms, models by llm slug, all models with current prices, and price history', async () => {
      const llm = { id: 'l1', slug: 'openai' } as Llm;
      const model = { id: 'm1', llmId: 'l1', slug: 'gpt-4o', isActive: true, retiredAt: null } as Model;
      const price = { id: 'p1', modelId: 'm1' } as ModelPrice;

      llmRepo.find.mockResolvedValue([llm]);
      expect((await svc.listLlms()).items).toEqual([llm]);

      llmRepo.findOne.mockResolvedValueOnce(null);
      expect((await svc.listModelsByLlmSlug('missing')).items).toEqual([]);

      llmRepo.findOne.mockResolvedValueOnce(llm);
      modelRepo.find.mockResolvedValueOnce([model]);
      priceRepo.find.mockResolvedValueOnce([price]);
      const byLlm = await svc.listModelsByLlmSlug('openai');
      expect(byLlm.items[0].currentPrice).toBe(price);

      modelRepo.find.mockResolvedValueOnce([]);
      expect((await svc.listModels()).items).toEqual([]);

      priceRepo.find.mockResolvedValueOnce([price]);
      expect((await svc.listPriceHistory('m1')).items).toEqual([price]);
    });

    it('resolves capabilities and status and handles missing LLM/model errors', async () => {
      const llm = { id: 'l1', slug: 'openai' } as Llm;
      const model = {
        id: 'm1',
        slug: 'gpt-4o',
        maxContextTokens: 128_000,
        supportsToolCalling: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        supportsVision: false,
        isActive: true,
        retiredAt: null,
      } as Model;

      llmRepo.findOne.mockResolvedValueOnce(llm);
      modelRepo.findOne.mockResolvedValueOnce(model);
      expect(await svc.resolveModelCapabilities('openai', 'gpt-4o')).toMatchObject({
        maxContextTokens: 128_000,
        supportsVision: false,
      });

      llmRepo.findOne.mockResolvedValueOnce(llm);
      modelRepo.findOne.mockResolvedValueOnce(model);
      expect(await svc.resolveModelStatus('openai', 'gpt-4o')).toEqual({ isActive: true, retiredAt: null });

      llmRepo.findOne.mockResolvedValueOnce(null);
      await expect(svc.resolveModelCapabilities('bad', 'm')).rejects.toThrow("Unknown LLM 'bad'");

      llmRepo.findOne.mockResolvedValueOnce(llm);
      modelRepo.findOne.mockResolvedValueOnce(null);
      await expect(svc.resolveModelStatus('openai', 'bad')).rejects.toThrow("Unknown model 'openai/bad'");

      llmRepo.findOne.mockResolvedValueOnce(null);
      await expect(svc.createModel('bad', 'm', 'M')).rejects.toThrow(NotFoundException);
    });
  });
});
