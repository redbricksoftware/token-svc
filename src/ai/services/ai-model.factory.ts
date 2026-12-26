import { createHash } from 'node:crypto';
import { Inject, Injectable, OnModuleDestroy, Optional, ServiceUnavailableException } from '@nestjs/common';
import { runAsAdmin } from '../../db/rls/rls-context.js';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import { createPinnedFetch } from '../../shared/fetch-pinned.js';
import { AI_TEST_MODEL_OVERRIDE } from '../ai.constants.js';
import { AiSettingsService, type ResolvedAiConfig } from './ai-settings.service.js';

type ConcreteLanguageModel = Exclude<LanguageModel, string>;

export interface ResolvedModelHandle {
  model: ConcreteLanguageModel;
  provider: string;
  modelId: string;
  source: 'db' | 'env' | 'test';
}

/**
 * Dynamically constructs and caches Vercel AI SDK `LanguageModel` instances
 * from BYOK settings (`AiSettingsService`) so key/provider/model updates take
 * effect immediately without restarting the NestJS process.
 *
 * Custom `baseUrl` / `openai-compatible` providers always route through
 * `createPinnedFetch()` for single-resolution DNS SSRF protection while
 * keeping response streams open until fully consumed.
 */
@Injectable()
export class AiModelFactory implements OnModuleDestroy {
  private cached: { fingerprint: string; model: ConcreteLanguageModel } | null = null;
  private readonly pinnedFetch = createPinnedFetch('baseUrl');

  constructor(
    private readonly settings: AiSettingsService,
    @Optional()
    @Inject(AI_TEST_MODEL_OVERRIDE)
    private readonly testModelOverride?: ConcreteLanguageModel,
  ) {}

  onModuleDestroy(): void {
    this.cached = null;
  }

  invalidate(): void {
    this.cached = null;
  }

  async resolveModel(): Promise<ResolvedModelHandle> {
    if (this.testModelOverride) {
      return {
        model: this.testModelOverride,
        provider: 'test',
        modelId: typeof this.testModelOverride === 'object' && 'modelId' in this.testModelOverride ? String(this.testModelOverride.modelId) : 'fake-model',
        source: 'test',
      };
    }

    const cfg = await runAsAdmin(() => this.settings.getResolved());
    if (!cfg.enabled || !cfg.configured || !cfg.provider || !cfg.model) {
      throw new ServiceUnavailableException({
        code: 'AI_NOT_CONFIGURED',
        message: 'AI assistant is not configured or is disabled. Configure an AI provider and API key in admin settings or via AI_* environment variables.',
      });
    }

    const fingerprint = this.fingerprint(cfg);
    if (this.cached && this.cached.fingerprint === fingerprint) {
      return {
        model: this.cached.model,
        provider: cfg.provider,
        modelId: cfg.model,
        source: cfg.source === 'db' ? 'db' : 'env',
      };
    }

    const model = this.buildModel(cfg);
    this.cached = { fingerprint, model };
    return {
      model,
      provider: cfg.provider,
      modelId: cfg.model,
      source: cfg.source === 'db' ? 'db' : 'env',
    };
  }

  private fingerprint(cfg: ResolvedAiConfig): string {
    const keyHash = cfg.apiKey ? createHash('sha256').update(cfg.apiKey).digest('hex').slice(0, 16) : 'none';
    return `${cfg.cacheVersion}|${cfg.provider}|${cfg.model}|${cfg.baseUrl ?? ''}|${keyHash}`;
  }

  private buildModel(cfg: ResolvedAiConfig): ConcreteLanguageModel {
    const modelId = cfg.model!;
    const baseURL = cfg.baseUrl ?? undefined;
    const customFetch = baseURL ? this.pinnedFetch : undefined;

    switch (cfg.provider) {
      case 'anthropic':
        return createAnthropic({
          apiKey: cfg.apiKey ?? undefined,
          baseURL,
          fetch: customFetch,
        })(modelId);

      case 'openai':
        return createOpenAI({
          apiKey: cfg.apiKey ?? undefined,
          baseURL,
          fetch: customFetch,
        })(modelId);

      case 'google':
        return createGoogleGenerativeAI({
          apiKey: cfg.apiKey ?? undefined,
          baseURL,
          fetch: customFetch,
        })(modelId);

      case 'openai-compatible':
        if (!baseURL) {
          throw new ServiceUnavailableException({
            code: 'AI_BASE_URL_REQUIRED',
            message: 'AI_BASE_URL is required when provider is openai-compatible.',
          });
        }
        return createOpenAICompatible({
          name: 'custom-openai-compatible',
          apiKey: cfg.apiKey ?? undefined,
          baseURL,
          fetch: this.pinnedFetch,
        })(modelId);

      default:
        throw new ServiceUnavailableException({
          code: 'AI_PROVIDER_UNSUPPORTED',
          message: `Unsupported AI provider: ${String(cfg.provider)}`,
        });
    }
  }
}
