import { jest } from '@jest/globals';
import type { AiService } from '@nestjs/ai';
import type { ConfigType } from '@nestjs/config';
import type { Response } from 'express';
import type { RequestWithApiAuth } from '../../auth/guards/auth-context.helper.js';
import type { aiConfig } from '../config/ai.config.js';
import type { AiModelFactory } from '../services/ai-model.factory.js';
import type { AiProposalService } from '../services/ai-proposal.service.js';
import type { AiSelfMeteringService } from '../services/ai-self-metering.service.js';
import type { AiSettingsService } from '../services/ai-settings.service.js';
import { AdminAiController } from './admin-ai.controller.js';
import { OrgAiController } from './org-ai.controller.js';
import { AiStatusController } from './ai-status.controller.js';

describe('AI Controllers', () => {
  const cfg: ConfigType<typeof aiConfig> = {
    provider: 'openai',
    model: 'gpt-4o',
    apiKey: 'sk-test',
    baseUrl: null,
    encryptionKeySet: true,
    maxSteps: 5,
    maxTokens: 1000,
    maxCostUsd: 0.5,
    mcpEnabled: true,
    selfMeterOrgId: null,
    throttleRpm: 20,
    timeoutMs: 10_000,
  };

  function makeStreamingMocks() {
    const pipeUIMessageStreamToResponse = jest.fn(async () => undefined);
    const streamText = jest.fn((opts: { onUsage?: (e: unknown) => void }) => {
      opts.onUsage?.({ inputTokens: 10, outputTokens: 5 });
      return { pipeUIMessageStreamToResponse };
    });
    const ai = { streamText } as unknown as AiService;
    const modelFactory = {
      resolveModel: jest.fn(async () => ({ model: { id: 'mock-model' } })),
      invalidate: jest.fn(),
    } as unknown as AiModelFactory;
    const selfMetering = { recordUsage: jest.fn() } as unknown as AiSelfMeteringService;
    return { ai, streamText, pipeUIMessageStreamToResponse, modelFactory, selfMetering };
  }

  it('AdminAiController handles settings, chat (UI & raw messages), and proposals', async () => {
    const { ai, streamText, pipeUIMessageStreamToResponse, modelFactory, selfMetering } = makeStreamingMocks();
    const settings = {
      getAdminSettingsDTO: jest.fn(async () => ({ provider: 'openai', configured: true })),
      updateSettings: jest.fn(async () => ({ provider: 'anthropic', configured: true })),
    } as unknown as AiSettingsService;
    const proposals = {
      getProposal: jest.fn(async () => ({ id: 'p1' })),
      confirmProposal: jest.fn(async () => ({ confirmed: true })),
      cancelProposal: jest.fn(async () => ({ cancelled: true })),
    } as unknown as AiProposalService;

    const ctrl = new AdminAiController(ai, settings, modelFactory, proposals, selfMetering, cfg, {
      includeMeterTools: true,
      includeBillingTargetTools: false,
    });

    expect(await ctrl.getSettings()).toEqual({ provider: 'openai', configured: true });
    expect(await ctrl.updateSettings({ provider: 'anthropic' } as never)).toEqual({ provider: 'anthropic', configured: true });
    expect(modelFactory.invalidate).toHaveBeenCalledTimes(1);

    const req = { apiKeyId: 'k1', apiKey: { id: 'k1', scope: 'admin' } } as unknown as RequestWithApiAuth;
    const res = {} as Response;
    await ctrl.chat({ messages: [{ role: 'user', content: 'hi' }] }, req, res);
    expect(streamText).toHaveBeenCalledWith(expect.objectContaining({ label: 'admin-copilot', maxSteps: 5 }));
    expect(selfMetering.recordUsage).toHaveBeenCalled();
    expect(pipeUIMessageStreamToResponse).toHaveBeenCalledWith(res);

    await ctrl.chat({ messages: [{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }] }, req, res);
    expect(streamText).toHaveBeenCalledTimes(2);

    const reqFallback = { apiKey: { id: 'k-fallback', scope: 'admin' } } as unknown as RequestWithApiAuth;
    expect(await ctrl.getProposal('p1', reqFallback)).toEqual({ id: 'p1' });
    expect(proposals.getProposal).toHaveBeenCalledWith('p1', 'k-fallback');
    expect(await ctrl.confirmProposal('p1', reqFallback)).toEqual({ confirmed: true });
    expect(await ctrl.cancelProposal('p1', {} as RequestWithApiAuth)).toEqual({ cancelled: true });
    expect(proposals.cancelProposal).toHaveBeenCalledWith('p1', '');
  });

  it('OrgAiController streams org-scoped chat with optional meter tools', async () => {
    const { ai, streamText, pipeUIMessageStreamToResponse, modelFactory, selfMetering } = makeStreamingMocks();
    const ctrl = new OrgAiController(ai, modelFactory, selfMetering, cfg, {
      includeMeterTools: true,
    });
    const req = { orgId: 'org-1', apiKeyId: 'ok-1' } as unknown as RequestWithApiAuth;
    const res = {} as Response;

    await ctrl.chat({ messages: [{ role: 'user', content: 'cost?' }] }, req, res);
    expect(streamText).toHaveBeenCalledWith(
      expect.objectContaining({
        label: 'org-copilot',
        caller: expect.objectContaining({ user: { scope: 'org', orgId: 'org-1', apiKeyId: 'ok-1' } }),
      }),
    );
    expect(pipeUIMessageStreamToResponse).toHaveBeenCalledWith(res);

    await ctrl.chat({ messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }] }, req, res);
    expect(streamText).toHaveBeenCalledTimes(2);
  });

  it('AiStatusController delegates to AiSettingsService.getPublicStatus', async () => {
    const settings = {
      getPublicStatus: jest.fn(async () => ({ enabled: true, provider: 'openai', model: 'gpt-4o' })),
    } as unknown as AiSettingsService;
    const ctrl = new AiStatusController(settings);
    expect(await ctrl.getStatus()).toEqual({ enabled: true, provider: 'openai', model: 'gpt-4o' });
  });
});
