import { BadRequestException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { isDeployedEnv } from '../../shared/config/isDeployedEnv.js';
import { resolveAndValidatePinnedTarget, SsrfPolicyError } from '../../shared/fetch-pinned.js';
import { aiConfig, isAiProvider, type AiProvider } from '../config/ai.config.js';
import { decryptAiKey, encryptAiKeyForStorage, hasValidAiEncryptionKey, isEncryptedAiKey } from '../crypto/ai-key-crypto.js';
import type { AiSettingsDTO, AiStatusDTO, UpdateAiSettingsDTO } from '../dto/ai.dto.js';
import { AiSettings, AI_SETTINGS_SINGLETON_ID } from '../entities/ai-settings.entity.js';
import { runAsAdmin } from '../../db/rls/rls-context.js';

export interface ResolvedAiConfig {
  enabled: boolean;
  configured: boolean;
  source: 'db' | 'env' | 'none';
  provider: AiProvider | null;
  model: string | null;
  apiKey: string | null;
  baseUrl: string | null;
  cacheVersion: number;
}

const RESOLVED_TTL_MS = 15_000;

@Injectable()
export class AiSettingsService {
  private readonly logger = new Logger(AiSettingsService.name);
  private cacheVersion = 0;
  private cached: { value: ResolvedAiConfig; readAt: number } | null = null;

  constructor(
    @InjectRepository(AiSettings)
    private readonly repo: Repository<AiSettings>,
    @Inject(aiConfig.KEY)
    private readonly cfg: ConfigType<typeof aiConfig>,
  ) {}

  getCacheVersion(): number {
    return this.cacheVersion;
  }

  /**
   * Resolves effective BYOK configuration. DB row (`enabled = true` with valid
   * provider/model) overrides env-var defaults; otherwise env defaults apply.
   * Never log the returned object (contains plaintext `apiKey`).
   */
  async getResolved(): Promise<ResolvedAiConfig> {
    const now = Date.now();
    if (this.cached && now - this.cached.readAt < RESOLVED_TTL_MS) {
      return this.cached.value;
    }

    const row = await this.loadRowSafe();
    const value = this.resolveFromRow(row);
    this.cached = { value, readAt: now };
    return value;
  }

  async getPublicStatus(): Promise<AiStatusDTO> {
    const resolved = await runAsAdmin(() => this.getResolved());
    return {
      enabled: resolved.enabled && resolved.configured,
      configured: resolved.configured,
      provider: resolved.provider,
      model: resolved.model,
      mcpEnabled: this.cfg.mcpEnabled,
    };
  }

  async getAdminSettingsDTO(): Promise<AiSettingsDTO> {
    const row = await this.loadRowSafe();
    const resolved = this.resolveFromRow(row);
    return {
      enabled: resolved.enabled && resolved.configured,
      configured: resolved.configured,
      source: resolved.source,
      provider: resolved.provider,
      model: resolved.model,
      hasApiKey: Boolean(resolved.apiKey),
      baseUrl: resolved.baseUrl,
      mcpEnabled: this.cfg.mcpEnabled,
      encryptionKeyConfigured: hasValidAiEncryptionKey(),
      updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
    };
  }

  async updateSettings(patch: UpdateAiSettingsDTO): Promise<AiSettingsDTO> {
    if (patch.baseUrl !== undefined && patch.baseUrl !== null && patch.baseUrl.trim() !== '') {
      await this.validateBaseUrl(patch.baseUrl.trim());
    }

    let row = await this.repo.findOne({ where: { id: AI_SETTINGS_SINGLETON_ID } });
    if (!row) {
      row = this.repo.create({ id: AI_SETTINGS_SINGLETON_ID, enabled: false, provider: null, model: null, apiKeyEnc: null, baseUrl: null });
    }

    if (patch.enabled !== undefined) row.enabled = patch.enabled;
    if (patch.provider !== undefined) row.provider = patch.provider;
    if (patch.model !== undefined) row.model = patch.model?.trim() || null;
    if (patch.baseUrl !== undefined) row.baseUrl = patch.baseUrl?.trim() || null;

    if (patch.apiKey !== undefined) {
      if (patch.apiKey === null || patch.apiKey === '') {
        row.apiKeyEnc = null;
      } else {
        if (!hasValidAiEncryptionKey()) {
          throw new ServiceUnavailableException({
            code: 'AI_ENCRYPTION_KEY_MISSING',
            message: 'AI_ENCRYPTION_KEY (64-char hex) must be set to store encrypted API keys in the database.',
          });
        }
        row.apiKeyEnc = encryptAiKeyForStorage(patch.apiKey);
      }
    }

    row.updatedAt = new Date();
    await this.repo.save(row);

    this.cached = null;
    this.cacheVersion += 1;

    return this.getAdminSettingsDTO();
  }

  private async validateBaseUrl(url: string): Promise<void> {
    if (process.env.WEBHOOK_URL_POLICY_RELAXED === 'true' && !isDeployedEnv()) {
      try {
        new URL(url);
        return;
      } catch {
        throw new BadRequestException('baseUrl must be a valid URL');
      }
    }
    try {
      await resolveAndValidatePinnedTarget(url, 'baseUrl');
    } catch (err) {
      if (err instanceof SsrfPolicyError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
  }

  private async loadRowSafe(): Promise<AiSettings | null> {
    try {
      return await this.repo.findOne({ where: { id: AI_SETTINGS_SINGLETON_ID } });
    } catch (err) {
      this.logger.warn(`Failed to read ai_settings row; falling back to env config: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private resolveFromRow(row: AiSettings | null): ResolvedAiConfig {
    if (row && row.enabled && isAiProvider(row.provider) && row.model) {
      let apiKey: string | null = null;
      if (row.apiKeyEnc) {
        if (!isEncryptedAiKey(row.apiKeyEnc)) {
          this.logger.warn('ai_settings.api_key_enc is not in expected AES-256-GCM envelope; ignoring stored key');
        } else if (!hasValidAiEncryptionKey()) {
          this.logger.error('ai_settings has an encrypted key but AI_ENCRYPTION_KEY is missing or invalid');
        } else {
          apiKey = decryptAiKey(row.apiKeyEnc);
        }
      }
      const effectiveKey = apiKey ?? this.cfg.apiKey;
      const baseUrl = row.baseUrl ?? this.cfg.baseUrl;
      const configured = row.provider === 'openai-compatible' ? Boolean(baseUrl) : Boolean(effectiveKey);
      return {
        enabled: true,
        configured,
        source: 'db',
        provider: row.provider,
        model: row.model,
        apiKey: effectiveKey,
        baseUrl,
        cacheVersion: this.cacheVersion,
      };
    }

    if (this.cfg.provider && this.cfg.model) {
      const configured = this.cfg.provider === 'openai-compatible' ? Boolean(this.cfg.baseUrl) : Boolean(this.cfg.apiKey);
      if (configured) {
        return {
          enabled: true,
          configured: true,
          source: 'env',
          provider: this.cfg.provider,
          model: this.cfg.model,
          apiKey: this.cfg.apiKey,
          baseUrl: this.cfg.baseUrl,
          cacheVersion: this.cacheVersion,
        };
      }
    }

    return {
      enabled: false,
      configured: false,
      source: 'none',
      provider: row && isAiProvider(row.provider) ? row.provider : this.cfg.provider,
      model: row?.model ?? this.cfg.model,
      apiKey: null,
      baseUrl: row?.baseUrl ?? this.cfg.baseUrl,
      cacheVersion: this.cacheVersion,
    };
  }
}
