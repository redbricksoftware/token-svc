import 'reflect-metadata';
import { Injectable, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AgentFunction, AiModelError, AiModule, AiService, type AgentFunctionContext } from '@nestjs/ai';
import { FakeModel } from '@nestjs/ai/testing';
import { McpModule, McpRegistry, Tool } from '@nestjs/mcp';
import { z } from 'zod';
import { AdminApiKeyGuard } from '../auth/guards/admin-api-key.guard.js';
import { OrgApiKeyGuard } from '../auth/guards/org-api-key.guard.js';
import { ApiKeyService } from '../auth/services/api-key.service.js';
import { createUnconfiguredSentinelModel } from './ai.constants.js';
import { formatMicroCents } from './formatters/ai-money.formatter.js';

@Injectable()
@UseGuards(OrgApiKeyGuard)
class TestOrgCopilotTools {
  readonly seenOrgIds: string[] = [];

  @AgentFunction({
    name: 'org_test_balance',
    description: 'Read org balance pinned to caller org',
    scopes: ['org'],
  })
  @Tool({
    name: 'org_test_balance',
    description: 'Read org balance pinned to caller org',
  })
  getBalance(_input: Record<string, never>, ctx: AgentFunctionContext<unknown, { orgId?: string }>) {
    const orgId = ctx.user?.orgId ?? '';
    this.seenOrgIds.push(orgId);
    return { orgId, balance: formatMicroCents(5_500_000n) };
  }
}

@Injectable()
@UseGuards(AdminApiKeyGuard)
class TestAdminCopilotTools {
  @AgentFunction({
    name: 'admin_test_summary',
    description: 'Admin-only summary',
    inputSchema: z.object({ note: z.string().optional() }),
    scopes: ['admin'],
  })
  @Tool({
    name: 'admin_test_summary',
    description: 'Admin-only summary',
    inputSchema: z.object({ note: z.string().optional() }),
  })
  getSummary() {
    return { total: formatMicroCents(100_000_000n) };
  }
}

describe('AiModule + Guards + FakeModel + MCP dual-exposure', () => {
  const mockApiKeys = { verify: jest.fn() };

  it('executes guarded @AgentFunction loop with inline FakeModel and enforces tenant pinning', async () => {
    const model = new FakeModel([
      { toolCalls: [{ name: 'org_test_balance', input: {} }] },
      'Your balance is $0.055.',
    ]);

    const moduleRef = await Test.createTestingModule({
      imports: [
        AiModule.forRoot({
          models: { default: createUnconfiguredSentinelModel() },
          defaults: { maxSteps: 5, budget: { maxTokens: 10_000 } },
        }),
        McpModule.forRoot({
          name: 'token-svc-test',
          version: '0.1.0',
          path: false,
        }),
      ],
      providers: [
        { provide: ApiKeyService, useValue: mockApiKeys },
        OrgApiKeyGuard,
        AdminApiKeyGuard,
        TestOrgCopilotTools,
        TestAdminCopilotTools,
      ],
    }).compile();
    await moduleRef.init();

    const ai = moduleRef.get(AiService);
    const orgTools = moduleRef.get(TestOrgCopilotTools);
    const mcpRegistry = moduleRef.get(McpRegistry);

    // MCP registers both dual-decorated tools even when default AI model is unconfigured!
    const mcpToolNames = mcpRegistry.tools.map((t) => t.name);
    expect(mcpToolNames).toEqual(expect.arrayContaining(['org_test_balance', 'admin_test_summary']));

    // Org caller runs inline FakeModel and gets pre-formatted USD balance pinned to org-a
    const res = await ai.generateText({
      model,
      prompt: 'What is my balance?',
      tools: ['org_test_balance'],
      caller: { user: { scope: 'org', orgId: 'org-a', apiKeyId: 'k-org-a' }, scopes: ['org'] },
      maxSteps: 4,
    });

    expect(res.text).toBe('Your balance is $0.055.');
    expect(orgTools.seenOrgIds).toEqual(['org-a']);
    expect(model.calls[1]?.toolResults[0]?.output).toEqual({
      orgId: 'org-a',
      balance: { usd: '$0.055', cents: '5', microCents: '5500000' },
    });

    await moduleRef.close();
  });

  it('blocks org callers from invoking admin @AgentFunction tools via scopes & AdminApiKeyGuard', async () => {
    const model = new FakeModel([
      { toolCalls: [{ name: 'admin_test_summary', input: {} }] },
      'Refused.',
    ]);

    const moduleRef = await Test.createTestingModule({
      imports: [AiModule.forRoot({ models: { default: model } })],
      providers: [
        { provide: ApiKeyService, useValue: mockApiKeys },
        OrgApiKeyGuard,
        AdminApiKeyGuard,
        TestAdminCopilotTools,
      ],
    }).compile();
    await moduleRef.init();

    const ai = moduleRef.get(AiService);
    const res = await ai.generateText({
      model,
      prompt: 'Show all org costs',
      tools: ['admin_test_summary'],
      caller: { user: { scope: 'org', orgId: 'org-a', apiKeyId: 'k-org-a' }, scopes: ['org'] },
    });

    const toolOutput = model.calls[1]?.toolResults[0]?.output;
    expect(JSON.stringify(toolOutput).toLowerCase()).toMatch(/forbidden|unauthorized|scope|denied|error/);
    expect(res.text).toBe('Refused.');

    await moduleRef.close();
  });

  it('enforces AdminApiKeyGuard and OrgApiKeyGuard directly on AiExecutionContext', async () => {
    const adminGuard = new AdminApiKeyGuard(mockApiKeys as unknown as ApiKeyService);
    const orgGuard = new OrgApiKeyGuard(mockApiKeys as unknown as ApiKeyService);

    const makeAiCtx = (user: Record<string, unknown>, scopes?: string[]) =>
      ({
        getType: () => 'ai',
        getArgs: () => [{}, { user, scopes }],
        getArgByIndex: (i: number) => (i === 0 ? {} : { user, scopes }),
        getClass: () => TestAdminCopilotTools,
        getHandler: () => TestAdminCopilotTools.prototype.getSummary,
      }) as unknown as Parameters<AdminApiKeyGuard['canActivate']>[0];

    await expect(adminGuard.canActivate(makeAiCtx({ scope: 'admin', apiKeyId: 'a1' }, ['admin']))).resolves.toBe(true);
    await expect(adminGuard.canActivate(makeAiCtx({ scope: 'org', orgId: 'o1' }, ['org']))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(adminGuard.canActivate(makeAiCtx({ scope: 'org', orgId: 'o1' }, ['admin']))).rejects.toBeInstanceOf(UnauthorizedException);

    await expect(orgGuard.canActivate(makeAiCtx({ scope: 'org', orgId: 'o1' }, ['org']))).resolves.toBe(true);
    await expect(orgGuard.canActivate(makeAiCtx({ scope: 'org' }, ['org']))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(orgGuard.canActivate(makeAiCtx({ scope: 'admin' }, ['admin']))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('sentinel default model fails with AI_NOT_CONFIGURED when called without an inline model', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AiModule.forRoot({ models: { default: createUnconfiguredSentinelModel() } })],
    }).compile();
    await moduleRef.init();

    const ai = moduleRef.get(AiService);
    await expect(ai.generateText({ prompt: 'hi', retry: false })).rejects.toBeInstanceOf(AiModelError);
    await expect(ai.generateText({ prompt: 'hi', retry: false })).rejects.toThrow(/not configured/i);

    await moduleRef.close();
  });

  it('stops multi-step loops when maxSteps is reached', async () => {
    const model = new FakeModel(() => ({ toolCalls: [{ name: 'org_test_balance', input: {} }] }));
    const moduleRef = await Test.createTestingModule({
      imports: [AiModule.forRoot({ models: { default: model } })],
      providers: [{ provide: ApiKeyService, useValue: mockApiKeys }, OrgApiKeyGuard, TestOrgCopilotTools],
    }).compile();
    await moduleRef.init();

    const ai = moduleRef.get(AiService);
    const res = await ai.generateText({
      model,
      prompt: 'loop forever',
      tools: ['org_test_balance'],
      caller: { user: { scope: 'org', orgId: 'org-a' }, scopes: ['org'] },
      maxSteps: 2,
    });

    expect(model.calls.length).toBeLessThanOrEqual(2);
    expect(res.steps.length).toBeLessThanOrEqual(2);

    await moduleRef.close();
  });
});
