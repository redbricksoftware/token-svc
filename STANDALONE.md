# Standalone Guide: `@redbricksoftware/token-svc`

`@redbricksoftware/token-svc` is a self-contained NestJS microservice that tracks LLM token usage, computes exact integer costs from an effective-dated pricing catalog, optionally enforces prepaid/postpaid credit ledgers with atomic reservations and velocity caps, delivers HMAC-signed threshold alerts, and exports monthly billing CSVs.

It has **zero private dependencies** and uses **zero floating-point math** for money or credits.

---

## 1. Prerequisites

- Node.js 22+
- PostgreSQL 15+ (Docker Compose provides Postgres 16)
- Redis 7+ (Docker Compose provides Redis 7)

---

## 2. Local Quickstart

```bash
cp .env.example .env
# Edit .env and set strong >=32-char secrets for:
#   ADMIN_BOOTSTRAP_KEY (must start with tok_admin_)
#   EXPORT_URL_SIGNING_KEY
#   CURSOR_SIGNING_SECRET

docker compose up -d
npm install
npm run migration:run
npm run build
npm run start:dev
```

Verify health:

```bash
curl http://localhost:3001/healthz
curl http://localhost:3001/readyz
```

Open interactive API docs (disabled when `NODE_ENV=production`): `http://localhost:3001/docs`.

---

## 3. Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `NODE_ENV` | Yes | — | `development`, `test`, `staging`, or `production` |
| `DATABASE_URL` | Yes | — | PostgreSQL connection URI |
| `REDIS_URL` | Yes | — | Redis connection URI |
| `ADMIN_BOOTSTRAP_KEY` | Yes | — | Initial admin API key (`tok_admin_...`, >= 32 chars). Inserted once if no admin keys exist. |
| `EXPORT_URL_SIGNING_KEY` | Yes | — | HS256 secret (>= 32 chars) for signing billing export CSV download URLs |
| `CURSOR_SIGNING_SECRET` | Yes | — | HMAC secret (>= 32 chars) for signing pagination cursors |
| `PUBLIC_BASE_URL` | Yes | — | Public base URL embedded in billing webhook `lineItemsUrl` (HTTPS with TLD required in prod/staging) |
| `PORT` | No | `3001` | HTTP port |
| `HOST` | No | `0.0.0.0` | HTTP bind host (`127.0.0.1` recommended behind a reverse proxy) |
| `CORS_ALLOWED_ORIGINS` | Prod/Staging | `http://localhost:5173` | Comma-separated allowed origins |
| `WEBHOOK_HEADER_PREFIX` | No | `X-TokenSvc` | Prefix for outbound webhook HMAC headers (`<prefix>-Signature`, `<prefix>-Signature-V2`, `<prefix>-Timestamp`, `<prefix>-Event-Id`) |
| `WEBHOOK_TIMEOUT_MS` | No | `10000` | Outbound webhook request timeout (ms) |
| `METERING_ENABLED` | No | `true` | Set `'false'` to temporarily short-circuit usage writes |
| `MAILER_PROVIDER` | No | `log` | `'log'` or `'ses'` (requires `AWS_REGION` and `MAIL_FROM_ADDRESS` when `'ses'`) |
| `DATABASE_SSL` | Prod | `false` | Set `'true'` for Postgres TLS (required in production) |
| `DATABASE_CA_CERT` | Prod w/ SSL | — | Base64-encoded PEM CA bundle (required when `DATABASE_SSL=true` in production) |
| `THROTTLE_ORG_RPS` | No | `100` | Per-API-key rate limit for org keys |
| `THROTTLE_ADMIN_RPS` | No | `10` | Per-API-key rate limit for admin keys |
| `LOG_LEVEL` | No | `info` | Pino log level |
| `OTEL_ENABLED` | No | `false` | Set `'true'` to enable OpenTelemetry tracing |

---

## 4. API Keys & Auth

| Scope | Key format | Header |
|---|---|---|
| Admin | `tok_admin_<base64url>` | `X-Admin-Key: <plaintext>` |
| Org | `tok_live_<base64url>` | `Authorization: Bearer <plaintext>` |

Only bcrypt hashes and short prefixes are stored. Plaintext keys are returned **once** on creation.

---

## 5. End-to-End API Walkthrough

```bash
BASE=http://localhost:3001
ADMIN_KEY=tok_admin_replace_with_at_least_32_random_chars

# 1. Create an organization
ORG_ID=$(curl -s -X POST "$BASE/v1/admin/organizations" \
  -H "X-Admin-Key: $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Acme","emailRecipients":["billing@acme.com"]}' | jq -r '.id')

# 2. Issue an org API key
ORG_KEY=$(curl -s -X POST "$BASE/v1/admin/organizations/$ORG_ID/api-keys" \
  -H "X-Admin-Key: $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"name":"primary"}' | jq -r '.plaintext')

# 3. Register an LLM provider, model, and effective-dated price (micro-cents per token; 1¢ = 1,000,000 µ¢)
curl -s -X POST "$BASE/v1/admin/catalog/llms" \
  -H "X-Admin-Key: $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"slug":"anthropic","displayName":"Anthropic"}'

MODEL_ID=$(curl -s -X POST "$BASE/v1/admin/catalog/models" \
  -H "X-Admin-Key: $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"llmSlug":"anthropic","slug":"claude-sonnet-4","displayName":"Claude Sonnet 4"}' | jq -r '.id')

curl -s -X POST "$BASE/v1/admin/catalog/models/$MODEL_ID/prices" \
  -H "X-Admin-Key: $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"inputMicroCentsPerToken":"300","outputMicroCentsPerToken":"1500","effectiveFrom":"2026-01-01T00:00:00.000Z"}'

# 4. (Optional) Configure a credit peg (micro-cents per 1 credit, e.g. 1 credit = $0.01 = 1,000,000 µ¢)
curl -s -X POST "$BASE/v1/admin/credit/peg" \
  -H "X-Admin-Key: $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"creditValueMicroCents":"1000000","effectiveFrom":"2026-01-01T00:00:00.000Z"}'

# 5. Record a usage event (org key or admin key)
curl -s -X POST "$BASE/v1/usage" \
  -H "Authorization: Bearer $ORG_KEY" -H "Content-Type: application/json" \
  -d "{\"name\":\"chat\",\"occurredAt\":\"$(date -u +%FT%TZ)\",\"llm\":\"anthropic\",\"model\":\"claude-sonnet-4\",\"inputTokens\":\"1200\",\"outputTokens\":\"400\",\"idempotencyKey\":\"req-123\"}"

# 6. Estimate cost before calling an LLM
curl -s -X POST "$BASE/v1/organizations/$ORG_ID/credit/estimate" \
  -H "Authorization: Bearer $ORG_KEY" -H "Content-Type: application/json" \
  -d '{"llm":"anthropic","model":"claude-sonnet-4","estimate":{"inputTokens":"10000","outputTokens":"2000"}}'

# 7. Query daily rollups and breakdowns (admin key)
curl -s "$BASE/v1/admin/usage/$ORG_ID/rollups?from=2026-01-01T00:00:00Z&to=2027-01-01T00:00:00Z" \
  -H "X-Admin-Key: $ADMIN_KEY"
curl -s "$BASE/v1/admin/usage/$ORG_ID/breakdown?from=2026-01-01T00:00:00Z&to=2027-01-01T00:00:00Z&by=MODEL" \
  -H "X-Admin-Key: $ADMIN_KEY"
```

---

## 6. Webhook Signatures

Every alert and billing-export webhook carries (with `WEBHOOK_HEADER_PREFIX`, default `X-TokenSvc`):

- `<prefix>-Timestamp`: Unix epoch seconds when sent
- `<prefix>-Event-Id`: stable idempotency id across retries
- `<prefix>-Signature-V2`: `sha256=<hex>` HMAC-SHA256 over `v2.<timestamp>.<eventId>.<rawBody>`
- `<prefix>-Signature`: `sha256=<hex>` HMAC-SHA256 over `<rawBody>`

Verify using `@redbricksoftware/token-svc-shared-dto/network` (`verifyWebhookSignature`, `parseWebhookTimestamp`).

---

## 7. Connecting `@redbricksoftware/token-svc-ui`

This service natively exposes all endpoints expected by `@redbricksoftware/token-svc-ui` in **`apiStyle: 'direct'`** mode:
- `GET /v1/admin/organizations/:id/webhooks`
- `GET /v1/admin/organizations/:id/exports/:exportId.csv` (accepts `?sig=<jwt>` OR `X-Admin-Key`)
- `POST /v1/organizations/:orgId/credit/estimate`
- `GET /v1/admin/api-keys`

For production browser apps, wrap these routes behind a thin authenticated BFF proxy and configure `token-svc-ui` with `apiStyle: 'bff'`.

---

## 8. Money & Credit Units

- **Token counts:** integer decimal strings (`"1200"`)
- **Costs:** integer cents as decimal strings (`"42"` = `$0.42`)
- **Prices:** integer micro-cents per token (`1 cent = 1,000,000 µ¢`)
- **Credits:** integer micro-credits (`1 credit = 1,000,000 micro-credits`)
