<h1 align="center">@redbricksoftware/token-svc</h1>

<p align="center">
  Standalone usage-based metering, rating, credit/cap ledger, and billing-submission platform for LLM tokens and generalized billable meters.
</p>

<p align="center">
  <a href="https://github.com/redbricksoftware/token-svc/blob/main/package.json"><img src="https://img.shields.io/github/package-json/v/redbricksoftware/token-svc?color=0ea5e9&label=version" alt="Version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/redbricksoftware/token-svc?color=22c55e" alt="License" /></a>
  <a href="https://github.com/redbricksoftware/token-svc/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/redbricksoftware/token-svc/ci.yml?branch=main&label=build" alt="Build Status" /></a>
  <img src="https://img.shields.io/badge/Docker-Standalone-2496ED?logo=docker&logoColor=white" alt="Docker Standalone" />
  <a href="https://github.com/sponsors/redbricksoftware"><img src="https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa?logo=githubsponsors&logoColor=white" alt="Sponsor RedBrick Software" /></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/NestJS-12-E0234E?logo=nestjs&logoColor=white" alt="NestJS 12" />
  <img src="https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white" alt="TypeScript 6" />
  <img src="https://img.shields.io/badge/PostgreSQL-TypeORM-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL and TypeORM" />
  <img src="https://img.shields.io/badge/Redis-BullMQ-DC382D?logo=redis&logoColor=white" alt="Redis and BullMQ" />
  <img src="https://img.shields.io/badge/Billing-Stripe%20%7C%20HTTP%20%7C%20CSV-0d9488" alt="Billing Targets" />
  <img src="https://img.shields.io/badge/AI%20Copilot-MCP-6366f1" alt="AI Copilot and MCP" />
</p>

[![M8ven Score](https://m8ven.ai/badge/mcp/redbricksoftware-token-svc-c7yafk?v=c04b691c23280266e66213ebd4d9a57f)](https://m8ven.ai/mcp/redbricksoftware-token-svc-c7yafk?s=readme)

<p align="center">
  <a href="#core-capabilities">Capabilities</a> ·
  <a href="#docker-quickstart">Docker Quickstart</a> ·
  <a href="#ai-copilot--mcp-nestjsai--nestjsmcp">AI Copilot &amp; MCP</a> ·
  <a href="#development">Development</a> ·
  <a href="#license">License</a>
</p>

It tracks, rates, and enforces caps across LLM tokens and non-token usage, then **submits rated usage to external billing platforms** — it is **not** an invoicing or payment processor itself.

## Core Capabilities

- **LLM token metering & company-credit rate cards:** Input/output/cache-write/cache-read token tracking (single & batch), token-to-company-credit ratios with margin target & floor enforcement, credit peg fallback, and realized-margin reconciliation.
- **Generalized billable meters (`bigint` micro-units):** `1 = 1_000_000n` exact fixed-point representation supporting whole and fractional quantities (e.g. `0.1`, `1.5`, `100`) with zero float drift. Fits seats (PEPM/PUPM), outcomes, compute, storage, API calls, and manual professional services/hours.
- **Flexible rating & fixed fees:** `PER_UNIT`, `PACKAGE`, `GRADUATED`, and `VOLUME` tiered meter rate cards (with dry-run simulator), plus recurring `BASE_FEE` and one-time/recurring `FLAT_FEE` schedules.
- **Soft & hard caps + reservations:** Daily/weekly velocity warning alerts, `softCapExceeded` verdict flags, meter/dimension-scoped soft & hard caps, partial credit reservation settlement (`actualCreditsMicro` + `releasedDeltaMicro`), and custom reservation extend TTL.
- **3 pluggable billing submission targets (declarative mapping, zero `eval`):**
  1. `CSV_TEMPLATE` — custom-format CSV with OWASP formula escaping.
  2. `HTTP_MAPPED` — mapped external HTTP API push with SSRF-safe `fetchPinned` (`NONE`, `BEARER`, `API_KEY_HEADER`, `HMAC`, `BASIC`).
  3. `STRIPE` — submission-only Stripe Billing Meters + Invoice Items preserving fractional decimal quantities verbatim (or scaled via `valueScale`).
  - Supports dry-run preview, idempotent submission, keyset-paginated history, CSV download, replay, and leader-elected daily/weekly/monthly cron fan-out across active orgs.
- **Lean & standalone:** Zero `@kineticflux/*` dependencies; DTO classes implement pure TypeScript interfaces from [`@redbricksoftware/token-svc-sdk/types`](https://github.com/redbricksoftware/token-svc-sdk).

## Companion Repositories

- TypeScript SDK, proxy & webhook verification: [`@redbricksoftware/token-svc-sdk`](https://github.com/redbricksoftware/token-svc-sdk)
- React Admin UI & hooks: [`@redbricksoftware/token-svc-ui`](https://github.com/redbricksoftware/token-svc-ui)

## Documentation

- [STANDALONE.md](./STANDALONE.md) — Docker quickstart, migrations, bigint invariants, env vars, full REST API map, and billing adapters.
- [INTEGRATION_PROMPT.md](./INTEGRATION_PROMPT.md) — copy-paste agent prompt for integrating into your stack.

## Docker Quickstart

```bash
export ADMIN_BOOTSTRAP_KEY=tok_admin_$(openssl rand -hex 24)
export EXPORT_URL_SIGNING_KEY=$(openssl rand -hex 24)
export CURSOR_SIGNING_SECRET=$(openssl rand -hex 24)

docker compose up -d --build
docker compose run --rm token-svc npm run migration:run:prod
curl -sf http://localhost:3001/readyz
```

## AI Copilot & MCP (`@nestjs/ai` + `@nestjs/mcp`)

Zero-impact opt-in: when no AI provider key is configured, `GET /v1/ai/status` returns `{ "enabled": false }`, chat routes return `503 AI_NOT_CONFIGURED`, and hot-path metering routes (`/v1/usage`, `/v1/meter-events`, `/v1/budget/check`) are completely untouched.

### Setup

```bash
cp .env.example .env
# Generate a 64-char hex (32-byte) AES-256-GCM key for encrypted BYOK storage:
openssl rand -hex 32   # paste into AI_ENCRYPTION_KEY in .env
npm run migration:run  # creates ai_settings singleton table (id = 1)
```

`.env` is gitignored across the repo; never commit real API keys or encryption keys.

### Environment Variables

| Variable | Default | Notes |
| --- | --- | --- |
| `AI_ENCRYPTION_KEY` | — | 64-char hex AES-256-GCM key. Required only when saving/decrypting DB-stored provider keys in `ai_settings`. |
| `AI_PROVIDER` | — | Optional env fallback: `anthropic`, `openai`, `google`, or `openai-compatible`. DB settings override when enabled. |
| `AI_MODEL` | — | Optional model ID (e.g. `claude-sonnet-4`, `gpt-4o`). |
| `AI_API_KEY` | — | Optional provider API key env default. Never returned over the wire. |
| `AI_BASE_URL` | — | Optional custom base URL (required for `openai-compatible`). Always SSRF-pinned via `createPinnedFetch()`. |
| `AI_MCP_ENABLED` | `false` | Set `'true'` to mount Streamable HTTP MCP at `POST /v1/mcp` using existing API keys (works even with no LLM key). |
| `AI_SELF_METER_ORG_ID` | — | Optional internal cost-center org UUID for waived, non-billable self-metering via `UsageService`. |
| `AI_MAX_STEPS` | `8` | Max tool-calling loop steps per chat turn. |
| `AI_MAX_TOKENS` | `32000` | Per-turn token circuit breaker. |
| `AI_MAX_COST_USD` | `1.0` | Per-turn cost circuit breaker. |
| `AI_TIMEOUT_MS` | `60000` | Per-step model call timeout (ms). |
| `THROTTLE_AI_RPM` | `20` | Dedicated requests-per-minute cap applied only to AI routes. |

### Endpoints & Guardrails

- `GET /v1/ai/status` (`Bearer tok_live_*` or `X-Admin-Key`) — returns `{ enabled, configured, provider, model, mcpEnabled }`.
- `GET / PUT /v1/admin/ai/settings` (`X-Admin-Key`) — read/save BYOK provider, model, encrypted key, and `baseUrl` with **no restart**; returns only `hasApiKey` booleans (never plaintext or ciphertext).
- `POST /v1/ai/chat` (`Bearer tok_live_*`) — streaming UI message SSE chat with read-only tools hard-pinned to the caller's `orgId`.
- `POST /v1/admin/ai/chat` (`X-Admin-Key`) — streaming admin copilot with cross-org diagnostics, dry-run simulators, and proposal-only mutations.
- `GET /v1/admin/ai/proposals/:id`, `POST /v1/admin/ai/proposals/:id/confirm`, `DELETE /v1/admin/ai/proposals/:id` (`X-Admin-Key`) — human-in-the-loop Proposal/Confirm for mutating/financial actions (atomic single-use Redis `GETDEL`, bound to the creating API key).
- `POST /v1/mcp` (when `AI_MCP_ENABLED=true`) — dual-exposes the exact same guarded `@AgentFunction()` tools via `@nestjs/mcp` `@Tool()`.

All monetary and quantity tool responses include pre-formatted USD/decimal strings alongside exact `bigint` micro-unit strings.

## Development

```bash
npm install
npm run typecheck
npm run build
npm run lint
NODE_OPTIONS=--experimental-vm-modules npm test
npm run audit:gate
```

The page of the MCP app (`mcp-app/`) is committed ready-built in `src/ai/mcp-app/assets`. After a change in `mcp-app/`, run `npm run build:mcp-app` and commit the result.

## Contributing

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](./LICENSE)
