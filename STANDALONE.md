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
| `DATABASE_URL` | PostgreSQL connection of the running service, as the runtime role. See [Database roles](#database-roles) |
| `DATABASE_MIGRATION_URL` | PostgreSQL connection of the migrations, as the owner of the tables (default: `DATABASE_URL`) |
| `RLS_ENFORCE_ROLE_CHECK` | Refuse to start as a role that is above row-level security or owns the tables (default: `true` with `NODE_ENV` `production` or `staging`) |
| `REDIS_URL` | Redis connection URL for BullMQ queues, rate limiting, and cron leader election |
| `PUBLIC_BASE_URL` | External URL used when generating signed CSV download URLs |
| `ADMIN_BOOTSTRAP_KEY` | Initial admin API key seeded on boot (min 32 chars, `tok_admin_*`) |
| `EXPORT_URL_SIGNING_KEY` | Secret used to sign billing export CSV download URLs (min 32 chars) |
| `CURSOR_SIGNING_SECRET` | Secret used to sign pagination cursors (min 32 chars) |
| `WEBHOOK_HEADER_PREFIX` | Outbound webhook signature header prefix (default `X-TokenSvc`) |
| `WEBHOOK_ALLOWED_HOSTS` | Hosts on a private network that webhooks may go to (default: none). See below |
| `STRIPE_SECRET_KEY` | Optional server-side fallback API key for `STRIPE` billing targets when not set per target |
| `CORS_ALLOWED_ORIGINS` | Allowed CORS origins |
| `METERING_ENABLED` | Enable/disable metering (`true` by default) |
| `THROTTLE_ORG_RPS` / `THROTTLE_ADMIN_RPS` | Per-key rate limits (default `100` / `10`) |
| `DATABASE_SSL`, `DATABASE_CA_CERT` | Production Postgres TLS settings |
| `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT` | Optional OpenTelemetry tracing |

See `.env.example` for the full list including mailer settings.

### Webhooks to a private network

An organization's webhook address must be a public `https` address. If the application that receives the webhooks runs next to this service, on a private network, list its host:

```
WEBHOOK_ALLOWED_HOSTS=billing-app:3000,10.0.4.7,[fd12:3456::7]:8443
```

- Each entry is a `host` (every port) or a `host:port` (only that port; `80` and `443` also match an address without a port). The host must match exactly, apart from upper and lower case. There are no wildcards, subdomains or address ranges. An IPv6 address stands in brackets. An entry that cannot be read stops the start.
- A listed host may use `http` and may have a private address: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10` or `fc00::/7`. This machine itself is only allowed when the entry says so, such as `localhost:3000` or `127.0.0.1:3000`.
- Link-local addresses (`169.254.0.0/16`, `fe80::/10`) and the metadata services of cloud providers are always refused, also when a listed name points there.
- The list applies when an address is saved and again at each delivery. A host that you remove gets no more webhooks if it is private or uses `http`. The name is still resolved once for each delivery, the connection goes to exactly that address, and redirects are not followed.
- It applies to `alertWebhookUrl` and `billingWebhookUrl` only, not to billing targets or `AI_BASE_URL`.

What it means: everyone with an admin key can make this service send signed `POST` requests to any path of a listed host, and can read the first part of an error answer in the delivery log. List only hosts that may receive that, with their port. Over `http` the content can be read and changed on the way; the signature shows a change, but does not hide anything.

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
| `1700000000008-feature-definitions` | `feature_definitions` |
| `1700000000009-api-key-mcp-rbac` | `api_keys.mcp_role` & `mcp_scopes` |
| `1700000000010-submission-idempotency-and-void-audit` | `billing_submissions.idempotency_key`, `meter_events.voided_at` & `voided_by` |
| `1700000000011-org-hierarchy-and-erp-billing` | `organizations` hierarchy, billing and credit pool columns, `org_hierarchy_closures`, `billing_org_id` on events |
| `1700000000012-scoped-keys-and-tenant-crypto` | `api_keys` class, scope mode, permissions & expiry, `org_encryption_keys`, encrypted webhook secrets |
| `1700000000013-row-level-security` | Row-level security for the tables of an organization |
| `1700000000014-discounts-and-feature-tags` | `discounts`, `org_discounts`, `org_discount_applications`, `meters.feature_key` |
| `1700000000015-config-drafts` | `config_drafts` |
| `1700000000016-speech-and-embedding-prices` | Catalog prices for speech and embedding models |
| `1700000000017-gemini-flash-price-2027` | Gemini 3.8 Flash price from 2027-01-01 |
| `1700000000018-alert-emailed-to` | `emailed_to` on the alert states: who already has the email |
| `1700000000019-value-checks` | Checks for credit prices, policies, API key scope, grant draws, limits and model prices |
| `1700000000020-usage-balance-index` | `usage_events_org_time_credits_idx`, in place of `usage_events_org_time_idx` |
| `1700000000021-undelivered-alerts-index` | `credit_alert_state_undelivered_idx` |
| `1700000000022-owner-policies` | Policies for the owner of the tables, so that it needs no superuser rights and no `BYPASSRLS` |
| `1700000000023-alert-sweep-turns` | `swept_at` on the alert states, `meter_alert_state_undelivered_idx` |

### Database roles

The service uses two roles. Neither is a superuser, and neither needs `BYPASSRLS`, `CREATEROLE` or `CREATEDB`.

| | Owner, `DATABASE_MIGRATION_URL` | Runtime, `DATABASE_URL` |
| --- | --- | --- |
| Example name | `token_svc_owner` | `token_svc_app` |
| Used by | `npm run migration:run:prod` only | the running service |
| In the database | `CONNECT`, and `CREATE` for the extension `pgcrypto`. Without `CREATE`, have the extension installed before the first migration | `CONNECT` |
| In the schema `public` | `USAGE`, `CREATE` | `USAGE` |
| On the tables | owns them, and the functions | `SELECT`, `INSERT`, `UPDATE`, `DELETE`; migration 13 grants this to a role named `token_svc_app` that exists by then |
| Must not | | be the owner or a member of it, be a superuser, or have `BYPASSRLS` |

[`docker/roles/create-roles.sql`](./docker/roles/create-roles.sql) makes both roles. Create them before the first migration.

**Your own Postgres.** As a superuser:

```bash
createdb token_svc
psql -d token_svc -f docker/roles/create-roles.sql
psql -d token_svc -c '\password token_svc_owner' -c '\password token_svc_app'
```

`docker-compose.yml` uses the superuser of its container as the owner. That works as well, but this role is above row-level security, so do not use it elsewhere.

**A managed Postgres.** Do the same as the administrator that the provider gives you. It needs `CREATEROLE`, and it must own the database, which it does if it created it. It does not have to be a superuser. The service itself never connects as this role.

**Another name for the runtime role, or one that was created after the migrations.** Run this as the owner:

```sql
GRANT USAGE ON SCHEMA public TO my_runtime_role; -- or as the administrator, if the owner may not
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO my_runtime_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO my_runtime_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO my_runtime_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO my_runtime_role;
```

**Another owner.** Three policies name the owner. After `REASSIGN OWNED`, or a restore as another role, run the migrations again as the new owner. That makes these policies anew, also when no migration is pending. A runner of your own should call `runMigrations(dataSource)` from the package, which does the same; `dataSource.runMigrations()` of TypeORM alone does not.

**Backups.** Row-level security is forced for the owner too, so a plain `pg_dump` as the owner stops with an error. Let it read all organizations:

```bash
PGOPTIONS='-c app.scope=admin' pg_dump --enable-row-security "$DATABASE_MIGRATION_URL" > backup.sql
```

Without `PGOPTIONS`, `--enable-row-security` writes a dump **without** the rows of the organizations, and says nothing. To restore as another owner, add `--no-owner --no-privileges` to the dump, set the same `PGOPTIONS` for `psql`, then run the grants and the migrations as above.

**What the start checks.** In a transaction that it rolls back, the service looks up an API key the way a request does. If that fails, it does not start, and the message says which right or policy is missing. With `RLS_ENFORCE_ROLE_CHECK` it also refuses a runtime role that is a superuser, has `BYPASSRLS`, or is a member of the owner.

**What this protects against.** Row-level security catches a mistake in the service: a query that forgets its organization finds nothing. It does not stop somebody who can run any SQL as the runtime role. The service itself chooses the organization, or all of them, with the setting `app.scope`, so whoever has this connection can too. Keep `DATABASE_URL` as secret as the data.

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
  - Usage: `POST /v1/admin/usage`, `POST /v1/admin/usage/batch`, `GET /v1/admin/usage/:orgId/rollups`, `GET /v1/admin/usage/:orgId/breakdown`, `GET /v1/admin/usage/:orgId/by-metadata` (see below), `GET /v1/admin/cost/cross-org-summary`
  - Credit peg, rate cards & recon: `GET|POST /v1/admin/credit/peg`, `GET|POST /v1/admin/credit/rate-cards`, `GET|PATCH|DELETE /v1/admin/credit/rate-cards/:id`, `POST .../publish|retire`, `GET .../margin-readout`, `GET /v1/admin/credit/reconciliation`
  - Credit grants: `GET|POST /v1/admin/organizations/:orgId/credit/grants`
  - Meters & rating: `GET|POST /v1/admin/meters`, `PATCH /v1/admin/meters/:id`, `GET|POST /v1/admin/meters/:meterId/rate-cards`, `POST /v1/admin/meters/rate-cards/:id/publish|retire|simulate`
  - Org meter events, fees & caps: `POST /v1/admin/meter-events`, `POST /v1/admin/meter-events/batch`, `GET /v1/admin/organizations/:orgId/meter-events`, `POST .../meter-events/:eventId/void`, `GET .../rating-summary`, `GET .../meter-usage/breakdown`, `GET|POST|PATCH|DELETE .../fee-schedules`, `GET|POST|PATCH|DELETE .../meter-caps`, `POST .../meters/:meterSlug/check`
  - Plans, entitlements & cross-org rating: `GET|POST /v1/admin/plans`, `GET|PATCH|DELETE /v1/admin/plans/:id`, `GET|PUT|DELETE /v1/admin/organizations/:orgId/plan`, `GET /v1/admin/organizations/:orgId/entitlements`, `GET /v1/admin/rating/cross-org-summary`
  - Billing targets & submissions: `GET|POST /v1/admin/billing-targets`, `GET|PATCH|DELETE /v1/admin/billing-targets/:id`, `POST .../preview|submit`, `GET /v1/admin/billing-submissions` (cursor-paginated), `GET /v1/admin/billing-submissions/:id/csv`, `POST /v1/admin/billing-submissions/:id/replay`
  - Webhook observability & test ping: `GET|PUT /v1/admin/organizations/:orgId/webhooks` (supports `alertEventFilter`), `GET /v1/admin/organizations/:orgId/webhooks/deliveries` (cursor-paginated), `POST .../deliveries/:deliveryId/replay`, `POST .../webhooks/test`

### Usage by a metadata key

`GET /v1/admin/usage/:orgId/by-metadata?key=projectId&from=...&to=...` groups the usage of one organization by the value that its events have under a key of their `metadata`.

- `limit` (1 to 100, default 20): how many groups to return, most credits first, then highest cost. `totals` covers all groups, also those beyond the limit; `withoutKey` covers the events that have no text, number or boolean under the key.
- `distinctKey`: also counts the different values under a second key in each group, such as sessions in each project.
- `filterKey` and `filterValue`, together: only events with exactly this value under that key.
- `splitBy=MODEL`: one group for each value and model.
- A key has 1 to 64 letters, digits, or `_ . : -`, and begins with a letter, a digit or `_`. A dot is part of the name and does not reach into nested objects.

The query reads every event of the organization in the window, so its time grows with the window. All counts and sums are strings.

`GET /v1/admin/cost/cross-org-summary` also has, for each organization, the events whose cost is unknown (`unknownCostEvents24h`, `unknownCostEvents7d`) and the time of its last event (`lastEventAt`).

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
