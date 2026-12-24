# `@redbricksoftware/token-svc`

Standalone, MIT-licensed **usage-based metering, rating, credit/cap ledger, and billing-submission platform** (NestJS + TypeORM + PostgreSQL + Redis/BullMQ).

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

## Development

```bash
npm install
npm run typecheck
npm run build
npm run lint
NODE_OPTIONS=--experimental-vm-modules npm test
npm run audit:gate
```

## License

[MIT](./LICENSE)
