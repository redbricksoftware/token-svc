import { Body, Controller, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { AiService } from '@nestjs/ai';
import { convertToModelMessages, type ModelMessage, type UIMessage } from 'ai';
import type { Response } from 'express';
import type { RequestWithApiAuth } from '../../auth/guards/auth-context.helper.js';
import { OrgApiKeyGuard } from '../../auth/guards/org-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import {
  AI_MODULE_FEATURE_OPTIONS,
  ORG_CORE_TOOL_NAMES,
  ORG_METER_TOOL_NAMES,
  type TokenAiModuleOptions,
} from '../ai.constants.js';
import { aiConfig } from '../config/ai.config.js';
import { AiChatRequestDTO } from '../dto/ai.dto.js';
import { AiModelFactory } from '../services/ai-model.factory.js';
import { AiSelfMeteringService } from '../services/ai-self-metering.service.js';

const AI_RPM = () => parsePositiveIntEnv('THROTTLE_AI_RPM', 20);

const ORG_SYSTEM_PROMPT = [
  'You are the token-svc Organization Assistant.',
  'All tools are strictly scoped to the authenticated organization. Never ask for or assume access to another organization.',
  'Monetary, credit, and quantity tool responses include pre-formatted USD/decimal strings — always cite those directly and NEVER do arithmetic on raw micro-cents, micro-credits, or micro-units.',
].join('\n');

function isUiMessageArray(messages: Array<Record<string, unknown>>): boolean {
  return messages.some((m) => Array.isArray(m.parts));
}

@ApiTags('ai')
@ApiBearerAuth('orgKey')
@Controller('v1/ai')
@UseGuards(OrgApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
@Throttle({ org: { ttl: 60_000, limit: AI_RPM } })
export class OrgAiController {
  private readonly toolNames: string[];

  constructor(
    private readonly ai: AiService,
    private readonly modelFactory: AiModelFactory,
    private readonly selfMetering: AiSelfMeteringService,
    @Inject(aiConfig.KEY)
    private readonly cfg: ConfigType<typeof aiConfig>,
    @Inject(AI_MODULE_FEATURE_OPTIONS)
    featureOpts: TokenAiModuleOptions,
  ) {
    this.toolNames = [
      ...ORG_CORE_TOOL_NAMES,
      ...(featureOpts.includeMeterTools ? ORG_METER_TOOL_NAMES : []),
    ];
  }

  @Post('chat')
  @ApiOperation({ summary: 'Stream an org-scoped read-only AI copilot conversation using the AI SDK UI message stream protocol.' })
  async chat(@Body() body: AiChatRequestDTO, @Req() req: RequestWithApiAuth, @Res() res: Response): Promise<void> {
    const handle = await this.modelFactory.resolveModel();
    const modelMessages = isUiMessageArray(body.messages)
      ? await convertToModelMessages(body.messages as unknown as UIMessage[])
      : (body.messages as unknown as ModelMessage[]);

    const stream = this.ai.streamText({
      label: 'org-copilot',
      model: handle.model,
      instructions: ORG_SYSTEM_PROMPT,
      messages: modelMessages,
      tools: this.toolNames,
      caller: {
        request: req,
        user: { scope: 'org' as const, orgId: req.orgId, apiKeyId: req.apiKeyId ?? req.apiKey?.id },
        scopes: ['org'],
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
}
