import { Body, Controller, Delete, Get, Inject, Param, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { AiService } from '@nestjs/ai';
import { convertToModelMessages, type ModelMessage, type UIMessage } from 'ai';
import type { Response } from 'express';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import type { RequestWithApiAuth } from '../../auth/guards/auth-context.helper.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import {
  ADMIN_CORE_TOOL_NAMES,
  ADMIN_METER_BILLING_TOOL_NAMES,
  AI_MODULE_FEATURE_OPTIONS,
  type TokenAiModuleOptions,
} from '../ai.constants.js';
import { aiConfig } from '../config/ai.config.js';
import { AiChatRequestDTO, AiSettingsDTO, UpdateAiSettingsDTO } from '../dto/ai.dto.js';
import { AiModelFactory } from '../services/ai-model.factory.js';
import { AiProposalService } from '../services/ai-proposal.service.js';
import { AiSelfMeteringService } from '../services/ai-self-metering.service.js';
import { AiSettingsService } from '../services/ai-settings.service.js';

const AI_RPM = () => parsePositiveIntEnv('THROTTLE_AI_RPM', 20);

const ADMIN_SYSTEM_PROMPT = [
  'You are the token-svc Admin Copilot.',
  'Use the provided tools to answer questions with exact data. Monetary and credit tool responses include pre-formatted USD/decimal strings — always cite those directly and NEVER do arithmetic on raw micro-cents, micro-credits, or micro-units.',
  'Mutating and financial actions (credit grants, rate card publish/retire, meter cap updates, meter event voids, billing replays) NEVER execute automatically. Calling a propose_* tool creates a dry-run proposal requiring explicit human confirmation.',
].join('\n');

function isUiMessageArray(messages: Array<Record<string, unknown>>): boolean {
  return messages.some((m) => Array.isArray(m.parts));
}

@ApiTags('ai-admin')
@ApiSecurity('adminKey')
@Controller('v1/admin/ai')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Throttle({ admin: { ttl: 60_000, limit: AI_RPM } })
export class AdminAiController {
  private readonly toolNames: string[];

  constructor(
    private readonly ai: AiService,
    private readonly settings: AiSettingsService,
    private readonly modelFactory: AiModelFactory,
    private readonly proposals: AiProposalService,
    private readonly selfMetering: AiSelfMeteringService,
    @Inject(aiConfig.KEY)
    private readonly cfg: ConfigType<typeof aiConfig>,
    @Inject(AI_MODULE_FEATURE_OPTIONS)
    featureOpts: TokenAiModuleOptions,
  ) {
    this.toolNames = [
      ...ADMIN_CORE_TOOL_NAMES,
      ...(featureOpts.includeMeterTools || featureOpts.includeBillingTargetTools ? ADMIN_METER_BILLING_TOOL_NAMES : []),
    ];
  }

  @Get('settings')
  @ApiOperation({ summary: 'Read current BYOK AI configuration metadata (never returns plaintext API keys).' })
  @ApiOkResponse({ type: AiSettingsDTO })
  getSettings(): Promise<AiSettingsDTO> {
    return this.settings.getAdminSettingsDTO();
  }

  @Put('settings')
  @ApiOperation({ summary: 'Update BYOK AI provider/model/key/baseUrl settings without restarting.' })
  @ApiOkResponse({ type: AiSettingsDTO })
  async updateSettings(@Body() dto: UpdateAiSettingsDTO): Promise<AiSettingsDTO> {
    const updated = await this.settings.updateSettings(dto);
    this.modelFactory.invalidate();
    return updated;
  }

  @Post('chat')
  @ApiOperation({ summary: 'Stream an admin AI copilot conversation using the AI SDK UI message stream protocol.' })
  async chat(@Body() body: AiChatRequestDTO, @Req() req: RequestWithApiAuth, @Res() res: Response): Promise<void> {
    const handle = await this.modelFactory.resolveModel();
    const modelMessages = isUiMessageArray(body.messages)
      ? await convertToModelMessages(body.messages as unknown as UIMessage[])
      : (body.messages as unknown as ModelMessage[]);

    const stream = this.ai.streamText({
      label: 'admin-copilot',
      model: handle.model,
      instructions: ADMIN_SYSTEM_PROMPT,
      messages: modelMessages,
      tools: this.toolNames,
      caller: {
        request: req,
        user: { scope: 'admin' as const, apiKeyId: req.apiKeyId ?? req.apiKey?.id },
        scopes: ['admin'],
      },
      maxSteps: this.cfg.maxSteps,
      timeout: this.cfg.timeoutMs,
      budget: {
        maxTokens: this.cfg.maxTokens,
        maxCost: this.cfg.maxCostUsd,
      },
      onUsage: (event) => this.selfMetering.recordUsage(event),
    });

    await stream.pipeUIMessageStreamToResponse(res);
  }

  @Get('proposals/:id')
  @ApiOperation({ summary: 'Inspect a pending AI write-action proposal.' })
  getProposal(@Param('id') id: string, @Req() req: RequestWithApiAuth) {
    return this.proposals.getProposal(id, req.apiKeyId ?? req.apiKey?.id ?? '');
  }

  @Post('proposals/:id/confirm')
  @ApiOperation({ summary: 'Explicitly confirm and execute a pending AI write-action proposal (single-use).' })
  confirmProposal(@Param('id') id: string, @Req() req: RequestWithApiAuth) {
    return this.proposals.confirmProposal(id, req.apiKeyId ?? req.apiKey?.id ?? '');
  }

  @Delete('proposals/:id')
  @ApiOperation({ summary: 'Cancel a pending AI write-action proposal.' })
  cancelProposal(@Param('id') id: string, @Req() req: RequestWithApiAuth) {
    return this.proposals.cancelProposal(id, req.apiKeyId ?? req.apiKey?.id ?? '');
  }
}
