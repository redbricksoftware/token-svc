import { randomUUID } from 'node:crypto';
import { runWithOrg } from '../../db/rls/rls-context.js';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { AiUsageEvent } from '@nestjs/ai';
import { UsageService } from '../../usage/services/usage.service.js';
import { aiConfig } from '../config/ai.config.js';

/**
 * Telemetry hook invoked by `AiService.onUsage` after each assistant step.
 *
 * `onUsage` is telemetry, NOT a billing ledger. When `AI_SELF_METER_ORG_ID`
 * is configured, raw token counts are recorded into `UsageService` strictly
 * under that internal cost-center org with `{ billable: false, waivedReason:
 * 'ai-copilot-internal' }` — never customer-billed. Any recording failure is
 * swallowed and logged so it never interrupts a chat stream.
 */
@Injectable()
export class AiSelfMeteringService {
  private readonly logger = new Logger(AiSelfMeteringService.name);

  constructor(
    @Inject(aiConfig.KEY)
    private readonly cfg: ConfigType<typeof aiConfig>,
    private readonly usage: UsageService,
  ) {}

  async recordUsage(event: AiUsageEvent): Promise<void> {
    this.logger.log(
      {
        label: event.label ?? 'ai-copilot',
        provider: event.model.provider,
        modelId: event.model.modelId,
        step: event.step,
        attempt: event.attempt,
        fallback: event.fallback,
        stream: event.stream,
        inputTokens: event.usage.inputTokens,
        outputTokens: event.usage.outputTokens,
        cachedInputTokens: event.usage.cachedInputTokens,
        cacheWriteInputTokens: event.usage.cacheWriteInputTokens ?? 0,
        reasoningTokens: event.usage.reasoningTokens,
        totalTokens: event.usage.totalTokens,
        cost: event.cost,
        durationMs: event.durationMs,
        finishReason: event.finishReason,
      },
      'ai.usage',
    );

    const orgId = this.cfg.selfMeterOrgId;
    if (!orgId) return;

    const cachedRead = Math.max(0, event.usage.cachedInputTokens ?? 0);
    const cacheWrite = Math.max(0, event.usage.cacheWriteInputTokens ?? 0);
    const nonCachedInput = Math.max(0, (event.usage.inputTokens ?? 0) - cachedRead - cacheWrite);

    try {
      await runWithOrg(orgId, () =>
        this.usage.record(
          orgId,
          {
            idempotencyKey: `ai-copilot:${event.label ?? 'chat'}:${event.step}:${randomUUID()}`,
            name: event.label ?? 'ai-copilot',
            llm: event.model.provider || 'ai-copilot',
            model: event.model.modelId || 'unknown',
            inputTokens: String(nonCachedInput),
            outputTokens: String(Math.max(0, event.usage.outputTokens ?? 0)),
            cacheReadTokens: String(cachedRead),
            cacheWriteTokens: String(cacheWrite),
            occurredAt: new Date().toISOString(),
          },
          {
            billable: false,
            waivedReason: 'ai-copilot-internal',
          },
        ),
      );
    } catch (err) {
      this.logger.warn(
        `Internal AI self-metering skipped (${event.model.provider}/${event.model.modelId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
