# token-svc Platform Configuration MCP — Design Spec

**Date:** 2026-12-25  
**Scope:** `token-svc-standalone` (portable core under `src/ai/`, standalone extensions in `src/ai/tools/` wired from `src/app.module.ts`)  
**Endpoint:** `v1/mcp` (Streamable HTTP via `@nestjs/mcp`, gated behind `AI_MCP_ENABLED=true`)

## 1. Goals

Expose the full `token-svc-standalone` platform configuration surface over MCP so external AI clients (Antigravity, Claude, Cursor, Gemini CLI) and host platforms can configure catalogs, credit pegs, rate cards, organizations, credit policies, plans, feature definitions, meters, fee schedules, caps, billing targets, and exports with defense-in-depth authorization, strict tenant pinning, secret redaction, and structured audit logging — with zero new npm dependencies and 100% backward compatibility on existing REST endpoints and Copilot proposal workflows.

## 2. Three-Layer Pluggable Auth & RBAC Model

Authentication and authorization are unified under `McpAuthService` (implementing `@nestjs/mcp`'s `McpTokenVerifier`) and `McpScopeGuard`. Mode selection is controlled by `MCP_AUTH_MODE` (`auto` | `custom` | `oauth` | `standalone`, default `auto`).

| Layer | Trigger | Mechanism |
| --- | --- | --- |
| **1. Injected Host Validator** | `MCP_AUTH_VALIDATOR` DI token (via `TokenAiModule.register({ authValidator })`) | Host app supplies `{ validate(req): Promise<McpPrincipal \| null> }` (e.g., KineticFlux session/JWT/API-key resolver). |
| **2. OAuth 2.1 / OIDC Resource Server** | `MCP_OAUTH_ISSUER` + `MCP_OAUTH_RESOURCE` (+ optional `MCP_OAUTH_JWKS_URI`, `MCP_OAUTH_AUDIENCE`, claim overrides) | Native `@nestjs/mcp` RFC 9728 Protected Resource Metadata + `McpAuthGate` `401`/`403` `WWW-Authenticate` challenges. JWTs verified via zero-dependency `JwksJwtVerifier` using Node built-in `crypto` (allowlisted `RS*`, `ES*` with IEEE P1363, `EdDSA`; `iss`, `aud`, `exp`, `nbf` with 30s skew; JWKS TTL cache + refetch on unknown `kid`). |
| **3. Standalone API-Key RBAC** | `X-Admin-Key: tok_admin_*`, `Authorization: Bearer tok_admin_*`, `Authorization: Bearer tok_live_*` | Verified by `ApiKeyService.verify()`. Reads nullable `api_keys.mcp_role` and `api_keys.mcp_scopes`. Unset `mcp_role`/`mcp_scopes` defaults to `billing_admin` for `admin` keys and `org_viewer` for `org` keys for backward compatibility. `MCP_ADMIN_READONLY=true` clamps standalone admin keys to `['token:admin:read']`. |

### Mode Resolution (`MCP_AUTH_MODE`)

- `custom`: only Layer 1 (`MCP_AUTH_VALIDATOR`); fail-closed if unset.
- `oauth`: only Layer 2 (`JwksJwtVerifier`).
- `standalone`: only Layer 3 (`ApiKeyService`).
- `auto`: Layer 1 if registered → Layer 2 if `MCP_OAUTH_ISSUER` is configured and bearer token is a 3-segment JWT → Layer 3 API key. Always fail-closed.

When OAuth is configured (`MCP_OAUTH_ISSUER` and `MCP_OAUTH_RESOURCE`), HTTP route-level `McpScopeGuard` is omitted so `McpAuthGate` emits standards-compliant RFC 9728 `401`/`403` `WWW-Authenticate` challenges without being overwritten. `McpScopeGuard` still enforces scope checks on every individual `@Tool()` invocation.

## 3. Scope Taxonomy & Role Mapping

### Scopes (`TOKEN_MCP_SCOPES`)

- `token:org:read` — read-only org-scoped tools, hard-pinned to `principal.orgId` (never accepts `orgId` from caller input).
- `token:admin:read` — read-only platform configuration, diagnostics, simulations, previews, and reconciliations.
- `token:admin:write` — non-financial mutations (catalog, org metadata, webhooks, credit policy, features, plans, meters, fee schedules, caps, billing target CRUD, meter events).
- `token:billing:admin` — financial/security mutations (credit peg, rate card publish/retire, metering toggle, credit grants/clawbacks, org API key issue/revoke, void meter events, billing target submit/replay/delete, billing export trigger, financial Copilot proposals).

### Roles (`ROLE_TO_SCOPES`)

| Role | Granted Scopes |
| --- | --- |
| `org_viewer` | `token:org:read` |
| `viewer` | `token:admin:read` |
| `operator` | `token:admin:read`, `token:admin:write` |
| `billing_admin` | `token:admin:read`, `token:admin:write`, `token:billing:admin` |

Explicit `mcp_scopes` on an API key override the role default when non-empty. Every registered MCP tool must exist in `TOOL_SCOPE_REGISTRY` (enforced by unit test and fail-closed in `McpScopeGuard` and `McpModule` `filter`).

### Database Migration (`1700000000009-api-key-mcp-rbac.ts`)

Adds two nullable columns to `api_keys`:
- `mcp_role varchar(32) NULL`
- `mcp_scopes text[] NULL`

Both are optional on `ApiKeyService.issue(...)` (defaulting to `null`). Existing keys and REST endpoints remain unchanged.

## 4. Tool Inventory

### Existing Dual-Decorated Copilot + MCP Tools (24 — unchanged)

- **Core Org (`org_ai.tools.ts`, `token:org:read`):** `org_get_credit_balance`, `org_list_active_reservations`, `org_get_usage_rollups`, `org_get_usage_breakdown`, `org_list_active_rate_cards`, `org_estimate_cost`.
- **Standalone Org Meters (`org-meters-ai.tools.ts`, `token:org:read`):** `org_list_meter_events`, `org_check_meter_caps`.
- **Core Admin (`admin-ai.tools.ts`):**
  - `token:admin:read`: `admin_cross_org_cost_summary`, `admin_org_deep_dive`, `admin_credit_rate_card_margin`, `admin_failed_webhook_deliveries`, `admin_run_integrity_check`.
  - `token:billing:admin`: `admin_propose_credit_grant`, `admin_propose_credit_rate_card_publish`, `admin_propose_credit_rate_card_retire`.
- **Standalone Admin Meters/Billing (`admin-meters-billing-ai.tools.ts`):**
  - `token:admin:read`: `admin_simulate_meter_rate_card`, `admin_preview_billing_target`, `admin_list_failed_billing_submissions`.
  - `token:admin:write`: `admin_propose_meter_cap_update`.
  - `token:billing:admin`: `admin_propose_meter_event_void`, `admin_propose_billing_submission_replay`, `admin_propose_meter_rate_card_publish`, `admin_propose_meter_rate_card_retire`.

### New Portable Platform Config Tools (`TokenAiModule`)

- **`mcp-catalog-credit.tools.ts` (17):**
  - `token:admin:read`: `token_svc_get_credit_peg`, `token_svc_list_llms`, `token_svc_list_models`, `token_svc_get_model_prices`, `token_svc_list_credit_rate_cards`, `token_svc_get_credit_rate_card`, `token_svc_credit_reconciliation`.
  - `token:admin:write`: `token_svc_create_llm`, `token_svc_create_model`, `token_svc_update_model_capabilities`, `token_svc_set_model_price`, `token_svc_create_credit_rate_card`, `token_svc_update_credit_rate_card`, `token_svc_delete_credit_rate_card`.
  - `token:billing:admin`: `token_svc_set_credit_peg`, `token_svc_publish_credit_rate_card`, `token_svc_retire_credit_rate_card`.
- **`mcp-orgs-ops.tools.ts` (18):**
  - `token:admin:read`: `token_svc_list_orgs`, `token_svc_get_org`, `token_svc_get_credit_policy`, `token_svc_list_credit_grants`, `token_svc_list_org_api_keys`, `token_svc_list_admin_api_keys`, `token_svc_get_org_webhooks`, `token_svc_list_webhook_deliveries`.
  - `token:admin:write`: `token_svc_create_org`, `token_svc_update_org`, `token_svc_update_credit_policy`, `token_svc_update_org_webhooks`, `token_svc_test_org_webhook`, `token_svc_replay_webhook_delivery`.
  - `token:billing:admin`: `token_svc_set_org_metering`, `token_svc_issue_credit_grant`, `token_svc_issue_org_api_key`, `token_svc_revoke_org_api_key`.

### New Standalone Platform Config Tools (`AppModule` via `extraImports`/`extraProviders`)

- **`mcp-plans-features.tools.ts` (17):**
  - `token:admin:read`: `token_svc_list_features`, `token_svc_get_feature`, `token_svc_list_plans`, `token_svc_get_plan`, `token_svc_get_org_plan`, `token_svc_get_org_entitlements`.
  - `token:admin:write`: `token_svc_create_feature`, `token_svc_update_feature`, `token_svc_delete_feature`, `token_svc_create_plan`, `token_svc_update_plan`, `token_svc_delete_plan`, `token_svc_assign_org_plan`, `token_svc_unassign_org_plan`.
  - `token:org:read` (hard-pinned to `principal.orgId`): `org_get_entitlements`, `org_get_meter_usage_summary`, `org_get_meter_usage_breakdown`.
- **`mcp-meters-billing.tools.ts` (33):**
  - `token:admin:read`: `token_svc_list_meters`, `token_svc_list_meter_rate_cards`, `token_svc_simulate_meter_rate_card`, `token_svc_list_org_meter_events`, `token_svc_get_org_rating_summary`, `token_svc_get_org_meter_breakdown`, `token_svc_cross_org_rating_summary`, `token_svc_list_org_fee_schedules`, `token_svc_list_org_meter_caps`, `token_svc_list_billing_targets`, `token_svc_get_billing_target`, `token_svc_preview_billing_target`, `token_svc_list_billing_submissions`, `token_svc_list_billing_exports`.
  - `token:admin:write`: `token_svc_create_meter`, `token_svc_update_meter`, `token_svc_create_meter_rate_card`, `token_svc_record_meter_event`, `token_svc_create_org_fee_schedule`, `token_svc_update_org_fee_schedule`, `token_svc_delete_org_fee_schedule`, `token_svc_create_org_meter_cap`, `token_svc_update_org_meter_cap`, `token_svc_delete_org_meter_cap`, `token_svc_create_billing_target`, `token_svc_update_billing_target`.
  - `token:billing:admin`: `token_svc_publish_meter_rate_card`, `token_svc_retire_meter_rate_card`, `token_svc_void_meter_event`, `token_svc_delete_billing_target`, `token_svc_submit_billing_target`, `token_svc_replay_billing_submission`, `token_svc_trigger_billing_export`.

## 5. Direct-Execution Safety Model

- **Annotations:** Every tool sets accurate MCP `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint: false`).
- **Dry-run previews:** High-impact mutations (`set_credit_peg`, `set_model_price`, `publish_credit_rate_card`, `retire_credit_rate_card`, `set_org_metering`, `issue_credit_grant`, `assign_org_plan`, `publish_meter_rate_card`, `retire_meter_rate_card`, `submit_billing_target`) accept `dryRun?: boolean` returning projected state without mutating data.
- **Idempotency keys:** Financial/event writes (`issue_credit_grant`, `record_meter_event`, `submit_billing_target`) require `idempotencyKey`.
- **Audit reasons & actor attribution:** `set_org_metering`, `issue_credit_grant`, and `void_meter_event` require `reason` and stamp `principal.actorId` into audit metadata.
- **Copilot proposals preserved:** All existing `admin_propose_*` tools remain proposal-only (never auto-executed) for in-app AI Copilot flows.

## 6. Secret Redaction & Audit Logging

- **`mcp-output-sanitizer.ts`:** Recursively redacts secret field names (`authSecret`, `apiKey`, `apiKeySecret`, `webhookSecret`, `signingSecret`, `secret`, `password`, `privateKey`, `keyHash`, `keyDigest`, `accessToken`, `refreshToken`, `plaintext`) and scrubs known secret string patterns (`tok_admin_*`, `tok_live_*`, `eval_mcp_*`, `sk-*`, `Bearer ...`). Safely converts `bigint` to string and handles circular references.
- **One-time plaintext opt-in:** `token_svc_issue_org_api_key` defaults `returnPlaintextKey: false`. Only when explicitly `true` does it attach the internal `ALLOW_ONE_TIME_PLAINTEXT` symbol, allowing **only** the top-level `plaintext` field through while still redacting every other field and pattern, accompanied by `sensitive: true` and a warning.
- **Audit interceptor (`AiToolAuditInterceptor`):** On `mcp` transport, logs structured `mcp.tool.call` events containing `{ transport, tool, actorId, authMode, role, scope, orgId, apiKeyId, dryRun, ok, durationMs }` (and sanitized `error` on failure). Tool arguments and secrets are never logged. Existing `'ai'` transport logging is unchanged.
