import { ServiceUnavailableException, type Type } from '@nestjs/common';
import type { LanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import type { McpAuthValidator } from './mcp/mcp-auth.types.js';

/**
 * Optional DI token allowing unit/e2e tests to inject a `@nestjs/ai/testing`
 * `FakeModel` (or any `LanguageModel`) directly without touching DB or env vars.
 */
export const AI_TEST_MODEL_OVERRIDE = Symbol('AI_TEST_MODEL_OVERRIDE');

export const AI_MODULE_FEATURE_OPTIONS = Symbol('AI_MODULE_FEATURE_OPTIONS');

export interface TokenAiModuleOptions {
  /** Include standalone-only meter event & cap tools. Default: false (for `token-svc` portability). */
  includeMeterTools?: boolean;
  /** Include standalone-only billing target tools. Default: false (for `token-svc` portability). */
  includeBillingTargetTools?: boolean;
  /** Optional custom MCP auth validator injected by host platform (Layer 1 auth). */
  authValidator?: McpAuthValidator | Type<McpAuthValidator>;
}

export const ORG_CORE_TOOL_NAMES = [
  'org_get_credit_balance',
  'org_list_active_reservations',
  'org_get_usage_rollups',
  'org_get_usage_breakdown',
  'org_list_active_rate_cards',
  'org_estimate_cost',
] as const;

export const ORG_METER_TOOL_NAMES = [
  'org_list_meter_events',
  'org_check_meter_caps',
] as const;

export const ADMIN_CORE_TOOL_NAMES = [
  'admin_cross_org_cost_summary',
  'admin_org_deep_dive',
  'admin_credit_rate_card_margin',
  'admin_failed_webhook_deliveries',
  'admin_run_integrity_check',
  'admin_propose_credit_grant',
  'admin_propose_credit_rate_card_publish',
  'admin_propose_credit_rate_card_retire',
] as const;

export const ADMIN_METER_BILLING_TOOL_NAMES = [
  'admin_simulate_meter_rate_card',
  'admin_preview_billing_target',
  'admin_list_failed_billing_submissions',
  'admin_propose_meter_cap_update',
  'admin_propose_meter_event_void',
  'admin_propose_billing_submission_replay',
  'admin_propose_meter_rate_card_publish',
  'admin_propose_meter_rate_card_retire',
] as const;

export const ALL_ADMIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...ADMIN_CORE_TOOL_NAMES,
  ...ADMIN_METER_BILLING_TOOL_NAMES,
]);

export const ALL_ORG_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...ORG_CORE_TOOL_NAMES,
  ...ORG_METER_TOOL_NAMES,
]);

/**
 * Sentinel model registered in `AiModule.forRootAsync()` so NestJS boots cleanly
 * with zero AI credentials configured (since `assertModelRegistries` requires a
 * non-empty `models` map). Real calls resolve the live BYOK `LanguageModel` via
 * `AiModelFactory` and pass it inline to `AiService.streamText({ model, ... })`.
 */
export function createUnconfiguredSentinelModel(): Exclude<LanguageModel, string> {
  const fail = (): never => {
    throw new ServiceUnavailableException({
      code: 'AI_NOT_CONFIGURED',
      message: 'AI assistant is not configured or is disabled.',
    });
  };
  return new MockLanguageModelV4({
    provider: 'unconfigured',
    modelId: 'unconfigured',
    doGenerate: async () => fail(),
    doStream: async () => fail(),
  });
}
