# Integration Prompt — `@redbricksoftware/token-svc`

Copy and paste the prompt below into an AI coding agent in your project:

```text
Deploy and integrate `@redbricksoftware/token-svc` (usage-based metering, rating,
credit/cap ledger, and billing-submission platform) into this project. Read
`README.md` and `STANDALONE.md` in `token-svc` first, then execute these steps:

1. Deploy `token-svc` (Docker Compose or managed container):
   - Use the provided multi-stage `Dockerfile` and `docker-compose.yml`
     (Postgres + Redis + token-svc on port 3001).
   - Provide strong random values (min 32 chars) for `ADMIN_BOOTSTRAP_KEY`
     (`tok_admin_*`), `EXPORT_URL_SIGNING_KEY`, and `CURSOR_SIGNING_SECRET`.
   - Optionally set `STRIPE_SECRET_KEY` if using `STRIPE` billing targets
     without per-target API keys.
   - On a Postgres of your own or a managed one, create the two database roles
     first (`docker/roles/create-roles.sql`, "Database roles" in `STANDALONE.md`).
   - Run `npm run migration:run:prod` to apply all migrations, then verify
     `GET /readyz` returns 200.

2. Wire backend SDK calls:
   - Install `@redbricksoftware/token-svc-sdk` (zero runtime/peer dependencies).
   - Use `createTokenSvcClient({ baseUrl, adminKey, apiKey })` to:
     - Provision orgs, API keys, and LLM/model prices.
     - Configure credit peg & token-to-credit ratio rate cards with margin floors.
     - Record single/batch token usage (`usage.record` / `usage.recordBatch`).
     - Define generalized meters (`seats`, `outcomes`, `compute`, `storage`,
       `pro-services`), tiered rate cards (`PER_UNIT`, `PACKAGE`, `GRADUATED`,
       `VOLUME`), fractional meter usage (`meters.record`), recurring `BASE_FEE` /
       `FLAT_FEE` schedules (`fees`), and soft/hard velocity or meter caps (`caps`).
     - Configure billing submission targets (`CSV_TEMPLATE`, `HTTP_MAPPED`, or
       `STRIPE`), preview output, submit idempotently, and replay failures.

3. Wire browser reverse proxy & optional UI:
   - Never expose `tok_admin_*` keys to the browser.
   - Mount `createNodeProxyHandler` or `createFetchProxyHandler` from
     `@redbricksoftware/token-svc-sdk/proxy` behind your auth/admin middleware.
   - Optionally install `@redbricksoftware/token-svc-ui` (`styles.css` for
     non-Tailwind hosts, or Tailwind `@source` on `dist/`) and mount
     `<AdminConsole basePath="/admin/tokens" />` with `apiStyle: 'direct'`.

4. Verify:
   - Confirm `GET /healthz` and `GET /readyz` return 200.
   - Confirm unauthenticated `/v1/admin/*` calls return 401.
   - Smoke-test creating an org, defining a meter + rate card, recording a
     fractional meter event (`0.1`), and previewing a `CSV_TEMPLATE` target.
```
