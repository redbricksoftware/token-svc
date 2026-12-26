import { aiConfig, isAiProvider } from './ai.config.js';

describe('ai.config', () => {
  const origEnv = process.env;

  beforeEach(() => {
    process.env = { ...origEnv };
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('isAiProvider accepts known providers and rejects others', () => {
    expect(isAiProvider('anthropic')).toBe(true);
    expect(isAiProvider('openai')).toBe(true);
    expect(isAiProvider('google')).toBe(true);
    expect(isAiProvider('openai-compatible')).toBe(true);
    expect(isAiProvider('cohere')).toBe(false);
    expect(isAiProvider(123)).toBe(false);
  });

  it('parses configured env vars including encryption key hex validation and maxCostUsd', () => {
    process.env.AI_PROVIDER = ' OpenAI ';
    process.env.AI_MODEL = ' gpt-4o ';
    process.env.AI_API_KEY = ' sk-test ';
    process.env.AI_BASE_URL = ' https://api.example.com ';
    process.env.AI_ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.AI_MAX_COST_USD = '2.5';
    process.env.AI_MCP_ENABLED = 'true';
    process.env.AI_SELF_METER_ORG_ID = 'org-self';

    const cfg = aiConfig();
    expect(cfg).toMatchObject({
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.com',
      encryptionKeySet: true,
      maxCostUsd: 2.5,
      mcpEnabled: true,
      selfMeterOrgId: 'org-self',
    });
  });

  it('falls back safely on missing or invalid values', () => {
    process.env.AI_PROVIDER = 'invalid';
    delete process.env.AI_MODEL;
    delete process.env.AI_API_KEY;
    delete process.env.AI_BASE_URL;
    process.env.AI_ENCRYPTION_KEY = 'short';
    process.env.AI_MAX_COST_USD = '-5';
    process.env.AI_MCP_ENABLED = 'false';
    delete process.env.AI_SELF_METER_ORG_ID;

    const cfg = aiConfig();
    expect(cfg).toMatchObject({
      provider: null,
      model: null,
      apiKey: null,
      baseUrl: null,
      encryptionKeySet: false,
      maxCostUsd: 1.0,
      mcpEnabled: false,
      selfMeterOrgId: null,
    });
  });
});
