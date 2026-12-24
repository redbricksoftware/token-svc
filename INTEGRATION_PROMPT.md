# Integration Prompt — `@redbricksoftware/token-svc`

Copy and paste the prompt below into an AI coding agent in your project:

```text
Deploy and integrate `@redbricksoftware/token-svc` into this project. Read
`README.md` and `STANDALONE.md` in `token-svc` first, then execute these steps:

1. Deploy `token-svc` (Docker Compose or managed container):
   - Use the provided multi-stage `Dockerfile` and `docker-compose.yml`
     (Postgres 17 + Redis 7 + token-svc on port 3001).
   - Provide strong random values (min 32 chars) for `ADMIN_BOOTSTRAP_KEY`,
     `EXPORT_URL_SIGNING_KEY`, and `CURSOR_SIGNING_SECRET`.
   - Run `npm run migration:run:prod` once Postgres is healthy and verify
     `GET /readyz` returns 200.

2. Wire backend SDK calls:
   - Install `@redbricksoftware/token-svc-sdk` (zero runtime/peer dependencies).
   - Use `createTokenSvcClient({ baseUrl, adminKey })` to provision orgs,
     catalog models/prices, record usage, enforce credit checks/reservations,
     and trigger billing exports.

3. Wire browser reverse proxy & optional UI:
   - Never expose `tok_admin_*` keys to the browser.
   - Mount `createNodeProxyHandler` (Express/NestJS/Fastify) or
     `createFetchProxyHandler` (Next.js/Remix/Hono/Edge) from
     `@redbricksoftware/token-svc-sdk/proxy` behind your auth/admin middleware.
   - Optionally install `@redbricksoftware/token-svc-ui` (`styles.css` for
     non-Tailwind hosts, or Tailwind `@source` on `dist/`) and mount
     `<AdminConsole />` with `apiStyle: 'direct'`.

4. Verify:
   - Confirm `GET /healthz` and `GET /readyz` return 200.
   - Confirm unauthenticated `/v1/admin/*` calls return 401.
   - Smoke-test creating an org, setting a model price, and recording a usage event.
```
