import { Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { AiUsageEvent } from '@nestjs/ai';
import type { UsageService } from '../../usage/services/usage.service.js';
import type { aiConfig } from '../config/ai.config.js';
import { AiSelfMeteringService } from './ai-self-metering.service.js';

function makeEvent(): AiUsageEvent {
  return {
    label: 'org-copilot',
    model: { name: 'inline', provider: 'anthropic', modelId: 'claude-sonnet-4' },
    step: 0,
    attempt: 1,
    fallback: false,
    stream: true,
    usage: {
      inputTokens: 120,
      outputTokens: 40,
      totalTokens: 160,
      cachedInputTokens: 20,
      cacheWriteInputTokens: 10,
      reasoningTokens: 0,
    },
    durationMs: 250,
    finishReason: 'stop',
  };
}

function makeCfg(selfMeterOrgId: string | null): ConfigType<typeof aiConfig> {
  return {
    provider: null,
    model: null,
    apiKey: null,
    baseUrl: null,
    encryptionKeySet: false,
    maxSteps: 8,
    maxTokens: 32_000,
    maxCostUsd: 1,
    mcpEnabled: false,
    selfMeterOrgId,
    throttleRpm: 20,
    timeoutMs: 60_000,
  };
}

describe('AiSelfMeteringService', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('logs telemetry only when AI_SELF_METER_ORG_ID is unset', async () => {
    const usage = { record: jest.fn() } as unknown as UsageService;
    const svc = new AiSelfMeteringService(makeCfg(null), usage);
    await svc.recordUsage(makeEvent());
    expect(usage.record).not.toHaveBeenCalled();
  });

  it('records raw token counts as waived/non-billable under AI_SELF_METER_ORG_ID', async () => {
    const usage = { record: jest.fn().mockResolvedValue({}) } as unknown as UsageService;
    const svc = new AiSelfMeteringService(makeCfg('internal-ops-org'), usage);
    await svc.recordUsage(makeEvent());

    expect(usage.record).toHaveBeenCalledWith(
      'internal-ops-org',
      expect.objectContaining({
        name: 'org-copilot',
        llm: 'anthropic',
        model: 'claude-sonnet-4',
        inputTokens: '90',
        outputTokens: '40',
        cacheReadTokens: '20',
        cacheWriteTokens: '10',
      }),
      { billable: false, waivedReason: 'ai-copilot-internal' },
    );
  });

  it('swallows recording errors so chat streams are never disrupted', async () => {
    const usage = { record: jest.fn().mockRejectedValue(new Error('db down')) } as unknown as UsageService;
    const svc = new AiSelfMeteringService(makeCfg('internal-ops-org'), usage);
    await expect(svc.recordUsage(makeEvent())).resolves.toBeUndefined();
  });
});
