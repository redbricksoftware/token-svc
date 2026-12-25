# Standalone Deployment & Integration Guide (`@redbricksoftware/token-svc`)

`@redbricksoftware/token-svc` is a standalone, MIT-licensed NestJS microservice for authoritative usage-based metering, rating, credit/cap ledger management, and billing submission to external platforms (CSV exports, mapped HTTP APIs, and Stripe). It is **not** a billing/invoicing platform itself.

It has **zero `@kineticflux/*` dependencies**. Its companion packages are:

- **TypeScript SDK, proxy & webhook verification:** [`@redbricksoftware/token-svc-sdk`](https://github.com/redbricksoftware/token-svc-sdk)
- **React Admin UI & hooks:** [`@redbricksoftware/token-svc-ui`](https://github.com/redbricksoftware/token-svc-ui)

---

## 1. Docker Quickstart (Postgres + Redis + `token-svc`)

```bash
export ADMIN_BOOTSTRAP_KEY=tok_admin_$(openssl rand -hex 24)
export EXPORT_URL_SIGNING_KEY=$(openssl rand -hex 24)
export CURSOR_SIGNING_SECRET=$(openssl rand -hex 24)

docker compose up -d --build
docker compose run --rm token-svc npm run migration:run:prod
curl -sf http://localhost:3001/readyz
```

The production `Dockerfile` uses a multi-stage `node:22-slim` build, runs as non-root `USER node`, exposes `3001`, and includes a `/healthz` `HEALTHCHECK`.

---

## 2. Environment Variables

| Variable | Description |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection URL (migrations-only, `synchronize: false`) |
| `REDIS_URL` | Redis connection URL for BullMQ queues, rate limiting, and cron leader election |
| `PUBLIC_BASE_URL` | External URL used when generating signed CSV download URLs |
| `ADMIN_BOOTSTRAP_KEY` | Initial admin API key seeded on boot (min 32 chars, `tok_admin_*`) |
| `EXPORT_URL_SIGNING_KEY` | Secret used to sign billing export CSV download URLs (min 32 chars) |
| `CURSOR_SIGNING_SECRET` | Secret used to sign pagination cursors (min 32 chars) |
| `WEBHOOK_HEADER_PREFIX` | Outbound webhook signature header prefix (default `X-TokenSvc`) |
| `STRIPE_SECRET_KEY` | Optional server-side fallback API key for `STRIPE` billing targets when not set per target |
| `CORS_ALLOWED_ORIGINS` | Allowed CORS origins |
| `METERING_ENABLED` | Enable/disable metering (`true` by default) |
| `THROTTLE_ORG_RPS` / `THROTTLE_ADMIN_RPS` | Per-key rate limits (default `100` / `10`) |
| `DATABASE_SSL`, `DATABASE_CA_CERT` | Production Postgres TLS settings |
| `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT` | Optional OpenTelemetry tracing |

See `.env.example` for the full list including mailer settings.

---

## 3. Database Migrations (`synchronize: false`)

| Migration | Schema |
| --- | --- |
| `1700000000000-initial-schema` | Orgs, API keys, LLM/model catalog, prices, usage events, credit policies/grants/reservations, billing exports |
| `1700000000001-seed-catalog` | Initial LLM/model catalog seed |
| `1700000000002-credit-rate-cards` | `credit_rate_cards` + `usage_events.credit_rate_card_id` |
| `1700000000003-meters-fees-and-rating` | `meters`, `meter_events`, `meter_rate_cards`, `org_fee_schedules` |
| `1700000000004-meter-caps-and-billing-targets` | `org_meter_caps`, `billing_targets`, `billing_submissions` |
| `1700000000005-cap-alerts-and-webhook-deliveries` | `organizations.alert_event_filter`, `org_meter_caps.threshold_percents` & `enforce_hard_cap`, `meter_alert_state`, `webhook_deliveries` |
| `1700000000007-plans-entitlements-and-rate-card-terms` | `meter_rate_cards.included_quantity_micro` / `minimum_charge_cents` / `maximum_charge_cents`, `plans`, `org_plan_assignments` |

---

## 4. Exact Precision Invariants (`bigint`, Zero Floats)

- **Quantities (micro-units):** `1 = 1_000_000n` (`parseDecimalToMicro` / `formatMicroToDecimal`). Fractional usage like `0.1` seats/outcomes or `1.5` hours stores and aggregates with zero IEEE-754 drift.
- **Prices (micro-cents):** `1 ¢ = 1_000_000n µ¢`.
- **Credits (micro-credits):** `1 credit = 1_000_000n µ-credits`.
- **Rounding:** Half-up integer division via `roundDiv` across rating, credit conversion, and UI display.

---

## 5. REST API Map

- **Public:** `GET /healthz`, `GET /readyz`
- **Org-scoped (`Authorization: Bearer tok_live_*`):**
  - Token usage: `POST /v1/usage`, `POST /v1/usage/batch`
  - Meter usage: `POST /v1/meter-events`, `POST /v1/meter-events/batch`
  - Credits, entitlements & caps: `GET /v1/credit/rate-cards` (org or admin key), `GET /v1/organizations/:orgId/credit/balance`, `POST /v1/organizations/:orgId/credit/estimate`, `POST /v1/meters/:meterSlug/check`, `GET /v1/entitlements`, `GET /v1/meter-usage/summary`, `GET /v1/meter-usage/breakdown`
- **Admin-scoped (`X-Admin-Key: tok_admin_*`):**
  - Usage: `POST /v1/admin/usage`, `POST /v1/admin/usage/batch`, `GET /v1/admin/usage/:orgId/rollups`, `GET /v1/admin/usage/:orgId/breakdown`, `GET /v1/admin/cost/cross-org-summary`
  - Credit peg, rate cards & recon: `GET|POST /v1/admin/credit/peg`, `GET|POST /v1/admin/credit/rate-cards`, `GET|PATCH|DELETE /v1/admin/credit/rate-cards/:id`, `POST .../publish|retire`, `GET .../margin-readout`, `GET /v1/admin/credit/reconciliation`
  - Credit grants: `GET|POST /v1/admin/organizations/:orgId/credit/grants`
  - Meters & rating: `GET|POST /v1/admin/meters`, `PATCH /v1/admin/meters/:id`, `GET|POST /v1/admin/meters/:meterId/rate-cards`, `POST /v1/admin/meters/rate-cards/:id/publish|retire|simulate`
  - Org meter events, fees & caps: `POST /v1/admin/meter-events`, `POST /v1/admin/meter-events/batch`, `GET /v1/admin/organizations/:orgId/meter-events`, `POST .../meter-events/:eventId/void`, `GET .../rating-summary`, `GET .../meter-usage/breakdown`, `GET|POST|PATCH|DELETE .../fee-schedules`, `GET|POST|PATCH|DELETE .../meter-caps`, `POST .../meters/:meterSlug/check`
  - Plans, entitlements & cross-org rating: `GET|POST /v1/admin/plans`, `GET|PATCH|DELETE /v1/admin/plans/:id`, `GET|PUT|DELETE /v1/admin/organizations/:orgId/plan`, `GET /v1/admin/organizations/:orgId/entitlements`, `GET /v1/admin/rating/cross-org-summary`
  - Billing targets & submissions: `GET|POST /v1/admin/billing-targets`, `GET|PATCH|DELETE /v1/admin/billing-targets/:id`, `POST .../preview|submit`, `GET /v1/admin/billing-submissions` (cursor-paginated), `GET /v1/admin/billing-submissions/:id/csv`, `POST /v1/admin/billing-submissions/:id/replay`
  - Webhook observability & test ping: `GET|PUT /v1/admin/organizations/:orgId/webhooks` (supports `alertEventFilter`), `GET /v1/admin/organizations/:orgId/webhooks/deliveries` (cursor-paginated), `POST .../deliveries/:deliveryId/replay`, `POST .../webhooks/test`

### Standardized Alert Webhooks

Credit and meter cap alerts emit a versioned envelope with `eventType` (`WebhookEventTypeENUM`: `credit.threshold_reached`, `credit.soft_cap_reached`, `credit.hard_cap_reached`, `credit.velocity_cutoff_reached`, `credit.overage_started`, `credit.overage_cap_reached`, `credit.overage_closed`, `meter.threshold_reached`, `meter.soft_cap_reached`, `meter.hard_cap_reached`, `webhook.test`) and `occurredAt`, signed with HMAC-SHA256 V2 headers verifiable via `verifyTokenSvcWebhook` + `parseTokenSvcWebhookEvent`. Every attempt is recorded in `webhook_deliveries`, filtered by `alertEventFilter`, and replayable via API or UI.

Meter caps support optional `thresholdPercents` (e.g. `[75, 90]`), async threshold/soft/hard-cap webhooks + emails, inline `capWarnings` on `POST /v1/meter-events`, and opt-in `enforceHardCap: true` (rejects with HTTP `429 METER_HARD_CAP_EXCEEDED`).

---

## 6. Billing Submission Adapters

All adapters run off the same declarative `OrgPeriodRatingSummaryDTO` with **zero `eval`**:

1. **`CSV_TEMPLATE`:** Configurable delimiter, header row toggle, column ordering, transforms, and OWASP CSV formula escaping (`=`, `+`, `-`, `@`, `\t`, `\r`).
2. **`HTTP_MAPPED`:** Declarative header + line-item field mapping and transforms, custom static headers, `fetchPinned` SSRF protection, 512-char error body capture, and auth modes `NONE`, `BEARER`, `API_KEY_HEADER`, `HMAC`, and `BASIC`.
3. **`STRIPE`:** Submission-only adapter targeting Stripe Billing Meters (`/v1/billing/meter_events`) and Invoice Items (`/v1/invoiceitems`) with idempotency keys, `fetchPinned`, and dry-run preview. Fractional `quantityDecimal` values (e.g. `0.1`, `1.5`) are sent verbatim unless `valueScale > 1` is configured for integer-only Stripe meters.

Secrets (`authSecret`, `apiKey`) are redacted on reads and preserved across updates when omitted. `BillingTargetsCron` is leader-elected via Redis and fans out global targets (`orgId === null`) across active orgs with per-org error isolation.

---

## 7. Local Development & Verification

```bash
npm install
npm run typecheck
npm run build
npm run lint
NODE_OPTIONS=--experimental-vm-modules npm test
npm run test:int   # requires Docker (testcontainers)
npm run test:e2e   # requires Docker (testcontainers)
npm run audit:gate
```
