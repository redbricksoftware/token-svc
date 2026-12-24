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

describe('CatalogService — model capability columns (int)', () => {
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

  it('createModel persists capability columns and resolveModelCapabilities reads them', async () => {
    await svc.createLlm('test-llm-capabilities', 'Test LLM Capabilities');
    await svc.createModel('test-llm-capabilities', 'test-model-caps-full', 'Test Model Caps Full', {
      maxContextTokens: 200000,
      supportsToolCalling: true,
      supportsStructuredOutput: true,
      supportsStreaming: true,
      supportsVision: true,
    });
    const caps = await svc.resolveModelCapabilities('test-llm-capabilities', 'test-model-caps-full');
    expect(caps.maxContextTokens).toBe(200000);
    expect(caps.supportsToolCalling).toBe(true);
    expect(caps.supportsStructuredOutput).toBe(true);
    expect(caps.supportsStreaming).toBe(true);
    expect(caps.supportsVision).toBe(true);
  });

  it('defaults capabilities to conservative (0 / false) when unspecified', async () => {
    await svc.createModel('test-llm-capabilities', 'test-model-caps-legacy', 'Test Model Caps Legacy', undefined);
    const caps = await svc.resolveModelCapabilities('test-llm-capabilities', 'test-model-caps-legacy');
    expect(caps).toEqual({
      maxContextTokens: 0,
      supportsToolCalling: false,
      supportsStructuredOutput: false,
      supportsStreaming: false,
      supportsVision: false,
    });
  });

  it('resolveModelCapabilities rejects an unknown LLM with a 400', async () => {
    await expect(svc.resolveModelCapabilities('no-such-llm', 'whatever')).rejects.toThrow(/Unknown LLM/);
  });

  it('resolveModelCapabilities rejects an unknown model with a 400', async () => {
    await expect(svc.resolveModelCapabilities('test-llm-capabilities', 'no-such-model')).rejects.toThrow(/Unknown model/);
  });

  describe('migration-seeded capabilities', () => {
    it.each([
      ['anthropic', 'claude-fable-5-2', 1_000_000],
      ['anthropic', 'claude-opus-5-6', 1_000_000],
      ['anthropic', 'claude-sonnet-5-6', 1_000_000],
      ['anthropic', 'claude-haiku-5-5', 1_000_000],
      ['openai', 'gpt-6.3-astra', 1_050_000],
      ['openai', 'gpt-6.2-sol', 1_050_000],
      ['openai', 'gpt-6.1-terra', 1_050_000],
      ['openai', 'gpt-6-luna', 1_050_000],
    ])('seeds real capability values for %s/%s', async (llmSlug, modelSlug, maxContextTokens) => {
      const caps = await svc.resolveModelCapabilities(llmSlug, modelSlug);
      expect(caps).toEqual({
        maxContextTokens,
        supportsToolCalling: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        supportsVision: true,
      });
    });

    it('leaves a catalog model nobody has described at the conservative 0/false defaults', async () => {
      const caps = await svc.resolveModelCapabilities('google', 'gemini-2.5-pro');
      expect(caps).toEqual({
        maxContextTokens: 0,
        supportsToolCalling: false,
        supportsStructuredOutput: false,
        supportsStreaming: false,
        supportsVision: false,
      });
    });
  });

  describe('updateModelCapabilities', () => {
    it('updates all 5 fields and the change is visible via resolveModelCapabilities', async () => {
      await svc.createModel('test-llm-capabilities', 'test-model-caps-update', 'Test Model Caps Update', undefined);

      const updated = await svc.updateModelCapabilities('test-llm-capabilities', 'test-model-caps-update', {
        maxContextTokens: 128_000,
        supportsToolCalling: true,
        supportsStructuredOutput: true,
        supportsStreaming: false,
        supportsVision: true,
      });
      expect(updated).toEqual({
        maxContextTokens: 128_000,
        supportsToolCalling: true,
        supportsStructuredOutput: true,
        supportsStreaming: false,
        supportsVision: true,
      });

      const resolved = await svc.resolveModelCapabilities('test-llm-capabilities', 'test-model-caps-update');
      expect(resolved).toEqual(updated);
    });

    it('rejects an unknown LLM with a 400, without mutating anything', async () => {
      await expect(
        svc.updateModelCapabilities('no-such-llm', 'whatever', {
          maxContextTokens: 1,
          supportsToolCalling: true,
          supportsStructuredOutput: true,
          supportsStreaming: true,
          supportsVision: true,
        }),
      ).rejects.toThrow(/Unknown LLM/);
    });

    it('rejects an unknown model with a 400, without mutating anything', async () => {
      await expect(
        svc.updateModelCapabilities('test-llm-capabilities', 'no-such-model', {
          maxContextTokens: 1,
          supportsToolCalling: true,
          supportsStructuredOutput: true,
          supportsStreaming: true,
          supportsVision: true,
        }),
      ).rejects.toThrow(/Unknown model/);
    });
  });
});
