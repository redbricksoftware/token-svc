import { ServiceUnavailableException } from '@nestjs/common';
import type { LanguageModel } from 'ai';
import { AiModelFactory } from './ai-model.factory.js';
import type { AiSettingsService, ResolvedAiConfig } from './ai-settings.service.js';

function baseCfg(overrides: Partial<ResolvedAiConfig> = {}): ResolvedAiConfig {
  return {
    enabled: true,
    configured: true,
    provider: 'openai',
    model: 'gpt-4o-mini',
    apiKey: 'sk-test-1234',
    baseUrl: null,
    source: 'db',
    cacheVersion: 1,
    ...overrides,
  } as ResolvedAiConfig;
}

describe('AiModelFactory', () => {
  const settings = { getResolved: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns testModelOverride directly when provided', async () => {
    const fakeModel = { modelId: 'stub-model' } as unknown as Exclude<LanguageModel, string>;
    const factory = new AiModelFactory(settings as unknown as AiSettingsService, fakeModel);
    const resolved = await factory.resolveModel();
    expect(resolved).toEqual({
      model: fakeModel,
      provider: 'test',
      modelId: 'stub-model',
      source: 'test',
    });
    expect(settings.getResolved).not.toHaveBeenCalled();
  });

  it('throws AI_NOT_CONFIGURED when disabled, unconfigured, or missing provider/model', async () => {
    const factory = new AiModelFactory(settings as unknown as AiSettingsService);
    settings.getResolved.mockResolvedValueOnce(baseCfg({ enabled: false }));
    await expect(factory.resolveModel()).rejects.toBeInstanceOf(ServiceUnavailableException);

    settings.getResolved.mockResolvedValueOnce(baseCfg({ configured: false }));
    await expect(factory.resolveModel()).rejects.toBeInstanceOf(ServiceUnavailableException);

    settings.getResolved.mockResolvedValueOnce(baseCfg({ provider: null }));
    await expect(factory.resolveModel()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('caches resolved model per fingerprint and rebuilds after invalidate or config change', async () => {
    const factory = new AiModelFactory(settings as unknown as AiSettingsService);
    settings.getResolved.mockResolvedValue(baseCfg({ provider: 'openai', model: 'gpt-4o-mini' }));

    const first = await factory.resolveModel();
    const second = await factory.resolveModel();
    expect(second.model).toBe(first.model);
    expect(first.source).toBe('db');

    settings.getResolved.mockResolvedValue(baseCfg({ provider: 'anthropic', model: 'claude-sonnet-4', source: 'env' }));
    const third = await factory.resolveModel();
    expect(third.model).not.toBe(first.model);
    expect(third.provider).toBe('anthropic');
    expect(third.source).toBe('env');

    factory.invalidate();
    const fourth = await factory.resolveModel();
    expect(fourth.model).not.toBe(third.model);

    factory.onModuleDestroy();
    const fifth = await factory.resolveModel();
    expect(fifth.model).not.toBe(fourth.model);
  });

  it('supports google, openai-compatible with baseUrl, and rejects missing baseUrl or unknown provider', async () => {
    const factory = new AiModelFactory(settings as unknown as AiSettingsService);

    settings.getResolved.mockResolvedValueOnce(baseCfg({ provider: 'google', model: 'gemini-2.0-flash' }));
    expect((await factory.resolveModel()).provider).toBe('google');

    settings.getResolved.mockResolvedValueOnce(
      baseCfg({ provider: 'openai-compatible', model: 'local-llm', baseUrl: null }),
    );
    await expect(factory.resolveModel()).rejects.toBeInstanceOf(ServiceUnavailableException);

    settings.getResolved.mockResolvedValueOnce(
      baseCfg({ provider: 'openai-compatible', model: 'local-llm', baseUrl: 'https://llm.example.com/v1' }),
    );
    expect((await factory.resolveModel()).provider).toBe('openai-compatible');

    settings.getResolved.mockResolvedValueOnce(
      baseCfg({ provider: 'unsupported-provider' as ResolvedAiConfig['provider'], model: 'x' }),
    );
    await expect(factory.resolveModel()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
