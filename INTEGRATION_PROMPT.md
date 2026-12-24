# Agentic Integration Prompt: `@redbricksoftware/token-svc`

Copy and paste the prompt below into your AI coding agent (Claude Code, Cursor, Antigravity, Copilot, etc.) inside your application repository to integrate `@redbricksoftware/token-svc`.

---

```markdown
Integrate `@redbricksoftware/token-svc` (https://github.com/redbricksoftware/token-svc) into this application for authoritative LLM token tracking, cost calculation, optional credit enforcement, and monthly billing exports.

## Ecosystem Packages
- Service: `github:redbricksoftware/token-svc`
- Shared DTOs & webhook helpers: `github:redbricksoftware/token-svc-shared-dto`
- Optional React UI: `github:redbricksoftware/token-svc-ui`

## Goals
1. Install `github:redbricksoftware/token-svc-shared-dto` in this backend for wire types and HMAC webhook verification.
2. Add environment configuration:
   - `TOKEN_SVC_BASE_URL` (e.g. `http://localhost:3001`)
   - `TOKEN_SVC_ADMIN_KEY` (server-side only, never exposed to browsers)
   - `TOKEN_SVC_WEBHOOK_HEADER_PREFIX` (default `X-TokenSvc`)
3. Build a thin `TokenSvcClient` wrapper using `fetch` (or our existing HTTP client) with timeout and safe error handling (never log `X-Admin-Key` or `Authorization` headers):
   - Org provisioning: `POST /v1/admin/organizations` (idempotent on our tenant/org ID mapping)
   - Usage recording: `POST /v1/admin/usage` with `orgId`, `name`, `occurredAt` (ISO-8601 UTC), `llm`, `model`, `inputTokens`, `outputTokens`, optional `cacheWriteTokens`/`cacheReadTokens`, `idempotencyKey`, and optional `metadata` (plus `billable: false, waivedReason: "BYO"` when users bring their own API key).
   - Credit check / estimate / reservation (if enforcing limits):
     - `GET /v1/organizations/:orgId/credit/balance`
     - `POST /v1/organizations/:orgId/credit/estimate`
     - `POST /v1/admin/organizations/:orgId/credit/reserve` (pass `creditReservationId` into `POST /v1/admin/usage` to consume atomically)
   - Analytics: `GET /v1/admin/usage/:orgId/rollups` and `GET /v1/admin/usage/:orgId/breakdown?by=MODEL|VENDOR`.
4. Wire usage recording into our existing LLM invocation wrapper(s):
   - Always send stringified integer token counts (`String(tokens)`).
   - Always pass a deterministic `idempotencyKey` (e.g. request/span ID) so retries never double-count.
   - Do not block or crash user requests on transient metering failures (log and/or queue for retry).
5. If this app receives alert or billing-export webhooks from `token-svc`:
   - Capture the raw request body bytes before JSON parsing.
   - Verify `<prefix>-Signature-V2` using `verifyWebhookSignature` and `parseWebhookTimestamp` from `@redbricksoftware/token-svc-shared-dto/network`.
   - Reject timestamps outside ±5 minutes and deduplicate on `<prefix>-Event-Id`.
6. (Optional) If using `@redbricksoftware/token-svc-ui` in our frontend, scaffold thin BFF proxy routes matching `BFF_ROUTES` in `token-svc-ui`'s `STANDALONE.md` with proper admin vs org-member RBAC.

## Verification
- Add unit tests for `TokenSvcClient` and webhook signature verification.
- Run typecheck, lint, tests, and build.
- Report every file changed and list the exact env vars and seed steps (`llms`, `models`, `model_prices`, optional `credit/peg`) required to run end-to-end.
```
