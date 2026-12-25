import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { Repository } from 'typeorm';
import type { aiConfig } from '../config/ai.config.js';
import { encryptAiKey } from '../crypto/ai-key-crypto.js';
import type { AiSettings } from '../entities/ai-settings.entity.js';
import { AiSettingsService } from './ai-settings.service.js';

function makeCfg(overrides: Partial<ConfigType<typeof aiConfig>> = {}): ConfigType<typeof aiConfig> {
  return {
    provider: null,
    model: null,
    apiKey: null,
    baseUrl: null,
    encryptionKeySet: true,
    maxSteps: 8,
    maxTokens: 32_000,
    maxCostUsd: 1,
    mcpEnabled: false,
    selfMeterOrgId: null,
    throttleRpm: 20,
    timeoutMs: 60_000,
    ...overrides,
  };
}

describe('AiSettingsService', () => {
  const ORIGINAL_ENC_KEY = process.env.AI_ENCRYPTION_KEY;
  const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
  const ORIGINAL_RELAXED = process.env.WEBHOOK_URL_POLICY_RELAXED;

  beforeEach(() => {
    process.env.AI_ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.NODE_ENV = 'test';
    delete process.env.WEBHOOK_URL_POLICY_RELAXED;
  });

  afterAll(() => {
    if (ORIGINAL_ENC_KEY === undefined) delete process.env.AI_ENCRYPTION_KEY;
    else process.env.AI_ENCRYPTION_KEY = ORIGINAL_ENC_KEY;
    if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
    if (ORIGINAL_RELAXED === undefined) delete process.env.WEBHOOK_URL_POLICY_RELAXED;
    else process.env.WEBHOOK_URL_POLICY_RELAXED = ORIGINAL_RELAXED;
  });

  it('returns enabled: false when neither DB nor env is configured', async () => {
    const repo = { findOne: jest.fn().mockResolvedValue(null) } as unknown as Repository<AiSettings>;
    const svc = new AiSettingsService(repo, makeCfg());

    expect(await svc.getPublicStatus()).toEqual({
      enabled: false,
      configured: false,
      provider: null,
      model: null,
      mcpEnabled: false,
    });
  });

  it('falls back to env config when DB row is disabled', async () => {
    const repo = {
      findOne: jest.fn().mockResolvedValue({ id: 1, enabled: false, provider: null, model: null, apiKeyEnc: null, baseUrl: null, updatedAt: new Date() }),
    } as unknown as Repository<AiSettings>;
    const svc = new AiSettingsService(repo, makeCfg({ provider: 'anthropic', model: 'claude-sonnet-4', apiKey: 'sk-env' }));

    const dto = await svc.getAdminSettingsDTO();
    expect(dto.enabled).toBe(true);
    expect(dto.source).toBe('env');
    expect(dto.hasApiKey).toBe(true);
    expect(JSON.stringify(dto)).not.toContain('sk-env');
  });

  it('prefers encrypted DB row over env defaults and bumps cacheVersion on save', async () => {
    let row: AiSettings = {
      id: 1,
      enabled: true,
      provider: 'openai',
      model: 'gpt-4o',
      apiKeyEnc: encryptAiKey('sk-db-secret'),
      baseUrl: null,
      updatedAt: new Date(),
    };
    const repo = {
      findOne: jest.fn().mockImplementation(() => Promise.resolve(row)),
      create: jest.fn((v) => v),
      save: jest.fn().mockImplementation((next: AiSettings) => {
        row = next;
        return Promise.resolve(next);
      }),
    } as unknown as Repository<AiSettings>;

    const svc = new AiSettingsService(repo, makeCfg({ provider: 'anthropic', model: 'claude-sonnet-4', apiKey: 'sk-env' }));
    const resolved = await svc.getResolved();
    expect(resolved.source).toBe('db');
    expect(resolved.provider).toBe('openai');
    expect(resolved.apiKey).toBe('sk-db-secret');

    const v0 = svc.getCacheVersion();
    const updated = await svc.updateSettings({ apiKey: 'sk-db-rotated', model: 'gpt-4o-mini' });
    expect(svc.getCacheVersion()).toBe(v0 + 1);
    expect(updated.hasApiKey).toBe(true);
    expect(JSON.stringify(updated)).not.toContain('sk-db-rotated');
    expect((await svc.getResolved()).apiKey).toBe('sk-db-rotated');
  });

  it('rejects private/metadata baseUrl via SSRF policy on updateSettings', async () => {
    const repo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v) => v),
      save: jest.fn(),
    } as unknown as Repository<AiSettings>;
    const svc = new AiSettingsService(repo, makeCfg());

    await expect(svc.updateSettings({ baseUrl: 'http://169.254.169.254/latest/meta-data' })).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('refuses to save an encrypted API key when AI_ENCRYPTION_KEY is unset', async () => {
    delete process.env.AI_ENCRYPTION_KEY;
    const repo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v) => v),
      save: jest.fn(),
    } as unknown as Repository<AiSettings>;
    const svc = new AiSettingsService(repo, makeCfg());

    await expect(svc.updateSettings({ apiKey: 'sk-new' })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(repo.save).not.toHaveBeenCalled();
  });
});
