import { SetMetadata } from '@nestjs/common';

export type TokenMcpScope =
  | 'token:org:read'
  | 'token:admin:read'
  | 'token:admin:write'
  | 'token:billing:admin';

export const TOKEN_MCP_SCOPES: readonly TokenMcpScope[] = [
  'token:org:read',
  'token:admin:read',
  'token:admin:write',
  'token:billing:admin',
] as const;

export type McpApiKeyRole = 'org_viewer' | 'viewer' | 'operator' | 'billing_admin';

export const ROLE_TO_SCOPES: Readonly<Record<McpApiKeyRole, readonly TokenMcpScope[]>> = {
  org_viewer: ['token:org:read'],
  viewer: ['token:admin:read'],
  operator: ['token:admin:read', 'token:admin:write'],
  billing_admin: ['token:admin:read', 'token:admin:write', 'token:billing:admin'],
};

export interface McpPrincipal {
  actorId: string;
  authMode: 'custom' | 'oauth' | 'api_key';
  role: string;
  scopes: ReadonlySet<string>;
  orgId?: string;
  apiKeyId?: string;
}

export interface McpRequestLike {
  headers: Record<string, string | string[] | undefined>;
  url?: string;
  method?: string;
  mcpPrincipal?: McpPrincipal;
  orgId?: string;
  apiKeyId?: string;
  apiKey?: { id: string; scope: 'org' | 'admin' };
}

export interface McpAuthValidator {
  validate(req: McpRequestLike): Promise<McpPrincipal | null>;
}

export const MCP_AUTH_VALIDATOR = Symbol('MCP_AUTH_VALIDATOR');
export const MCP_REQUIRED_SCOPES_KEY = 'mcp:required_scopes';

export const McpScopes = (...scopes: TokenMcpScope[]): MethodDecorator & ClassDecorator =>
  SetMetadata(MCP_REQUIRED_SCOPES_KEY, scopes);

export const TOOL_SCOPE_REGISTRY: ReadonlyMap<string, readonly TokenMcpScope[]> = new Map<
  string,
  readonly TokenMcpScope[]
>([
  // Existing core org tools (6)
  ['org_get_credit_balance', ['token:org:read']],
  ['org_list_active_reservations', ['token:org:read']],
  ['org_get_usage_rollups', ['token:org:read']],
  ['org_get_usage_breakdown', ['token:org:read']],
  ['org_list_active_rate_cards', ['token:org:read']],
  ['org_estimate_cost', ['token:org:read']],
  // Existing standalone org meter tools (2)
  ['org_list_meter_events', ['token:org:read']],
  ['org_check_meter_caps', ['token:org:read']],
  // New org-scoped entitlements & meter usage tools (4)
  ['org_get_entitlements', ['token:org:read']],
  ['org_get_meter_usage_summary', ['token:org:read']],
  ['org_get_meter_usage_breakdown', ['token:org:read']],
  ['org_list_discounts', ['token:org:read']],

  // Existing core admin tools (8)
  ['admin_cross_org_cost_summary', ['token:admin:read']],
  ['admin_org_deep_dive', ['token:admin:read']],
  ['admin_credit_rate_card_margin', ['token:admin:read']],
  ['admin_failed_webhook_deliveries', ['token:admin:read']],
  ['admin_run_integrity_check', ['token:admin:read']],
  ['admin_propose_credit_grant', ['token:billing:admin']],
  ['admin_propose_credit_rate_card_publish', ['token:billing:admin']],
  ['admin_propose_credit_rate_card_retire', ['token:billing:admin']],

  // Existing standalone admin meter/billing tools (8)
  ['admin_simulate_meter_rate_card', ['token:admin:read']],
  ['admin_preview_billing_target', ['token:admin:read']],
  ['admin_list_failed_billing_submissions', ['token:admin:read']],
  ['admin_propose_meter_cap_update', ['token:admin:write']],
  ['admin_propose_meter_event_void', ['token:billing:admin']],
  ['admin_propose_billing_submission_replay', ['token:billing:admin']],
  ['admin_propose_meter_rate_card_publish', ['token:billing:admin']],
  ['admin_propose_meter_rate_card_retire', ['token:billing:admin']],

  // New portable catalog & credit tools (17)
  ['token_svc_get_credit_peg', ['token:admin:read']],
  ['token_svc_set_credit_peg', ['token:billing:admin']],
  ['token_svc_list_llms', ['token:admin:read']],
  ['token_svc_create_llm', ['token:admin:write']],
  ['token_svc_list_models', ['token:admin:read']],
  ['token_svc_create_model', ['token:admin:write']],
  ['token_svc_update_model_capabilities', ['token:admin:write']],
  ['token_svc_get_model_prices', ['token:admin:read']],
  ['token_svc_set_model_price', ['token:admin:write']],
  ['token_svc_list_credit_rate_cards', ['token:admin:read']],
  ['token_svc_get_credit_rate_card', ['token:admin:read']],
  ['token_svc_create_credit_rate_card', ['token:admin:write']],
  ['token_svc_update_credit_rate_card', ['token:admin:write']],
  ['token_svc_delete_credit_rate_card', ['token:admin:write']],
  ['token_svc_publish_credit_rate_card', ['token:billing:admin']],
  ['token_svc_retire_credit_rate_card', ['token:billing:admin']],
  ['token_svc_credit_reconciliation', ['token:admin:read']],

  // Portable orgs & ops tools (27)
  ['token_svc_list_orgs', ['token:admin:read']],
  ['token_svc_get_org', ['token:admin:read']],
  ['token_svc_create_org', ['token:admin:write']],
  ['token_svc_update_org', ['token:admin:write']],
  ['token_svc_get_org_tree', ['token:admin:read']],
  ['token_svc_get_org_descendants', ['token:admin:read']],
  ['token_svc_reparent_org', ['token:admin:write']],
  ['token_svc_get_org_encryption_key', ['token:admin:read']],
  ['token_svc_rotate_org_encryption_key', ['token:billing:admin']],
  ['token_svc_cross_org_cost_summary', ['token:admin:read']],
  ['token_svc_get_org_usage_rollups', ['token:admin:read']],
  ['token_svc_get_org_usage_breakdown', ['token:admin:read']],
  ['token_svc_get_ai_settings', ['token:admin:read']],
  ['token_svc_get_credit_policy', ['token:admin:read']],
  ['token_svc_update_credit_policy', ['token:billing:admin']],
  ['token_svc_set_org_metering', ['token:billing:admin']],
  ['token_svc_list_credit_grants', ['token:admin:read']],
  ['token_svc_issue_credit_grant', ['token:billing:admin']],
  ['token_svc_list_org_api_keys', ['token:admin:read']],
  ['token_svc_issue_org_api_key', ['token:billing:admin']],
  ['token_svc_revoke_org_api_key', ['token:billing:admin']],
  ['token_svc_list_admin_api_keys', ['token:admin:read']],
  ['token_svc_get_org_webhooks', ['token:admin:read']],
  ['token_svc_update_org_webhooks', ['token:billing:admin']],
  ['token_svc_test_org_webhook', ['token:admin:write']],
  ['token_svc_list_webhook_deliveries', ['token:admin:read']],
  ['token_svc_replay_webhook_delivery', ['token:admin:write']],

  // Standalone plans, features & discounts tools (25 admin; 4 org listed above)
  ['token_svc_list_features', ['token:admin:read']],
  ['token_svc_get_feature', ['token:admin:read']],
  ['token_svc_create_feature', ['token:admin:write']],
  ['token_svc_update_feature', ['token:admin:write']],
  ['token_svc_delete_feature', ['token:admin:write']],
  ['token_svc_list_plans', ['token:admin:read']],
  ['token_svc_get_plan', ['token:admin:read']],
  ['token_svc_create_plan', ['token:admin:write']],
  ['token_svc_update_plan', ['token:admin:write']],
  ['token_svc_delete_plan', ['token:admin:write']],
  ['token_svc_get_org_plan', ['token:admin:read']],
  ['token_svc_assign_org_plan', ['token:admin:write']],
  ['token_svc_unassign_org_plan', ['token:admin:write']],
  ['token_svc_get_org_entitlements', ['token:admin:read']],
  ['token_svc_list_discounts', ['token:admin:read']],
  ['token_svc_get_discount', ['token:admin:read']],
  ['token_svc_create_discount', ['token:admin:write']],
  ['token_svc_update_discount', ['token:admin:write']],
  ['token_svc_delete_discount', ['token:admin:write']],
  ['token_svc_list_org_discounts', ['token:admin:read']],
  ['token_svc_assign_org_discount', ['token:admin:write']],
  ['token_svc_update_org_discount', ['token:admin:write']],
  ['token_svc_revoke_org_discount', ['token:admin:write']],
  ['token_svc_list_org_discount_applications', ['token:admin:read']],
  ['token_svc_preview_org_discounts', ['token:admin:read']],

  // New standalone meters & billing tools (33)
  ['token_svc_list_meters', ['token:admin:read']],
  ['token_svc_create_meter', ['token:admin:write']],
  ['token_svc_update_meter', ['token:admin:write']],
  ['token_svc_list_meter_rate_cards', ['token:admin:read']],
  ['token_svc_create_meter_rate_card', ['token:admin:write']],
  ['token_svc_publish_meter_rate_card', ['token:billing:admin']],
  ['token_svc_retire_meter_rate_card', ['token:billing:admin']],
  ['token_svc_simulate_meter_rate_card', ['token:admin:read']],
  ['token_svc_record_meter_event', ['token:admin:write']],
  ['token_svc_list_org_meter_events', ['token:admin:read']],
  ['token_svc_void_meter_event', ['token:billing:admin']],
  ['token_svc_get_org_rating_summary', ['token:admin:read']],
  ['token_svc_get_org_meter_breakdown', ['token:admin:read']],
  ['token_svc_cross_org_rating_summary', ['token:admin:read']],
  ['token_svc_list_org_fee_schedules', ['token:admin:read']],
  ['token_svc_create_org_fee_schedule', ['token:admin:write']],
  ['token_svc_update_org_fee_schedule', ['token:admin:write']],
  ['token_svc_delete_org_fee_schedule', ['token:admin:write']],
  ['token_svc_list_org_meter_caps', ['token:admin:read']],
  ['token_svc_create_org_meter_cap', ['token:admin:write']],
  ['token_svc_update_org_meter_cap', ['token:admin:write']],
  ['token_svc_delete_org_meter_cap', ['token:admin:write']],
  ['token_svc_list_billing_targets', ['token:admin:read']],
  ['token_svc_get_billing_target', ['token:admin:read']],
  ['token_svc_create_billing_target', ['token:billing:admin']],
  ['token_svc_update_billing_target', ['token:billing:admin']],
  ['token_svc_delete_billing_target', ['token:billing:admin']],
  ['token_svc_preview_billing_target', ['token:admin:read']],
  ['token_svc_submit_billing_target', ['token:billing:admin']],
  ['token_svc_list_billing_submissions', ['token:admin:read']],
  ['token_svc_replay_billing_submission', ['token:billing:admin']],
  ['token_svc_list_billing_exports', ['token:admin:read']],
  ['token_svc_trigger_billing_export', ['token:billing:admin']],

  // MCP Configuration Studio & Drafts tools (7 model-visible + 5 app-only = 12)
  ['token_svc_open_config_studio', ['token:admin:read']],
  ['token_svc_stage_setup_draft', ['token:admin:write']],
  ['token_svc_stage_org_deal_draft', ['token:admin:write']],
  ['token_svc_list_config_drafts', ['token:admin:read']],
  ['token_svc_get_config_draft', ['token:admin:read']],
  ['token_svc_discard_config_draft', ['token:admin:write']],
  ['token_svc_apply_config_draft', ['token:billing:admin']],
  ['token_svc_app_load_draft', ['token:admin:read']],
  ['token_svc_app_simulate_config_draft', ['token:admin:read']],
  ['token_svc_app_update_config_draft', ['token:admin:write']],
  ['token_svc_app_apply_config_draft', ['token:billing:admin']],
  ['token_svc_app_discard_config_draft', ['token:admin:write']],
]);

export function isPrincipalAuthorizedForScopes(
  principal: McpPrincipal | null | undefined,
  requiredScopes: readonly TokenMcpScope[] | undefined,
): boolean {
  if (!principal || !requiredScopes || requiredScopes.length === 0) {
    return false;
  }
  if (requiredScopes.includes('token:org:read') && !principal.orgId) {
    return false;
  }
  return requiredScopes.every((scope) => principal.scopes.has(scope));
}

export function readHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  const direct = headers[lower] ?? headers[name];
  if (typeof direct === 'string') return direct;
  if (Array.isArray(direct) && direct.length > 0) return direct[0];
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      if (typeof v === 'string') return v;
      if (Array.isArray(v) && v.length > 0) return v[0];
    }
  }
  return undefined;
}

export function attachPrincipalToRequest(req: McpRequestLike, principal: McpPrincipal): void {
  req.mcpPrincipal = principal;
  const hasAdminScope =
    principal.scopes.has('token:admin:read') ||
    principal.scopes.has('token:admin:write') ||
    principal.scopes.has('token:billing:admin');
  const scope: 'org' | 'admin' = hasAdminScope ? 'admin' : 'org';
  const id = principal.apiKeyId ?? principal.actorId;
  req.apiKeyId = id;
  req.apiKey = { id, scope };
  if (principal.orgId) {
    req.orgId = principal.orgId;
  }
}
