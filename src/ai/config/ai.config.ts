import { registerAs } from '@nestjs/config';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';

export const AI_PROVIDERS = ['anthropic', 'openai', 'google', 'openai-compatible'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export function isAiProvider(value: unknown): value is AiProvider {
  return typeof value === 'string' && (AI_PROVIDERS as readonly string[]).includes(value);
}

function parseOptionalPositiveFloat(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const aiConfig = registerAs('ai', () => {
  const rawProvider = process.env.AI_PROVIDER?.trim().toLowerCase();
  const provider: AiProvider | null = isAiProvider(rawProvider) ? rawProvider : null;
  const model = process.env.AI_MODEL?.trim() || null;
  const apiKey = process.env.AI_API_KEY?.trim() || null;
  const baseUrl = process.env.AI_BASE_URL?.trim() || null;

  return {
    provider,
    model,
    apiKey,
    baseUrl,
    encryptionKeySet: typeof process.env.AI_ENCRYPTION_KEY === 'string' && /^[0-9a-fA-F]{64}$/.test(process.env.AI_ENCRYPTION_KEY),
    maxSteps: parsePositiveIntEnv('AI_MAX_STEPS', 8),
    maxTokens: parsePositiveIntEnv('AI_MAX_TOKENS', 32_000),
    maxCostUsd: parseOptionalPositiveFloat(process.env.AI_MAX_COST_USD, 1.0),
    mcpEnabled: process.env.AI_MCP_ENABLED === 'true',
    selfMeterOrgId: process.env.AI_SELF_METER_ORG_ID?.trim() || null,
    throttleRpm: parsePositiveIntEnv('THROTTLE_AI_RPM', 20),
    timeoutMs: parsePositiveIntEnv('AI_TIMEOUT_MS', 60_000),
  };
});
