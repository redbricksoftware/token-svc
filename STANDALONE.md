# Standalone Deployment & Integration Guide (`@redbricksoftware/token-svc`)

`@redbricksoftware/token-svc` is a standalone, MIT-licensed NestJS microservice for authoritative LLM token usage accounting, model pricing catalog, credit policies/reservations, velocity caps, and signed billing CSV/webhook exports.

It has **zero `@kineticflux/*` dependencies**. Its companion packages are:

- **TypeScript SDK & reverse-proxy helpers:** [`@redbricksoftware/token-svc-sdk`](https://github.com/redbricksoftware/token-svc-sdk)
- **React Admin UI & hooks:** [`@redbricksoftware/token-svc-ui`](https://github.com/redbricksoftware/token-svc-ui)

---

## 1. Docker Quickstart (Turnkey Postgres + Redis + `token-svc`)

```bash
export ADMIN_BOOTSTRAP_KEY=$(openssl rand -hex 24)
export EXPORT_URL_SIGNING_KEY=$(openssl rand -hex 24)
export CURSOR_SIGNING_SECRET=$(openssl rand -hex 24)

docker compose up -d --build
docker compose run --rm token-svc npm run migration:run:prod
curl -sf http://localhost:3001/readyz
```

The production `Dockerfile` uses a multi-stage `node:22-slim` build, runs as non-root `USER node`, exposes `3001`, and includes a `/healthz` `HEALTHCHECK`.

---

## 2. Required Environment Variables

| Variable | Description |
| --- | --- |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | PostgreSQL connection (migrations-only, `synchronize: false`) |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | Redis connection for BullMQ queues and throttling |
| `PUBLIC_BASE_URL` | External URL used when generating signed CSV download URLs |
| `ADMIN_BOOTSTRAP_KEY` | Initial admin API key seeded on boot (min 32 chars) |
| `EXPORT_URL_SIGNING_KEY` | Secret used to sign billing export CSV download URLs (min 32 chars) |
| `CURSOR_SIGNING_SECRET` | Secret used to sign pagination cursors (min 32 chars) |
| `WEBHOOK_HEADER_PREFIX` | Optional outbound webhook signature header prefix (default `X-TokenSvc`) |

See `.env.example` for optional tuning (OTel tracing, SES email, reconciler settings).

---

## 3. Architecture & Wire Contract

- All NestJS `@nestjs/swagger` / `class-validator` / `class-transformer` DTO classes live in `src/dto/` and `implements` the pure TypeScript interfaces exported by `@redbricksoftware/token-svc-sdk/types`.
- SSRF / webhook HMAC network helpers live in `src/shared/network/` and `src/shared/validators/isPublicUrl.validator.ts`.
- Authentication:
  - Public: `GET /healthz`, `GET /readyz`
  - Org-scoped (`Authorization: Bearer tok_live_*`): `POST /v1/usage`, `GET /v1/organizations/:orgId/credit/balance`, `POST /v1/organizations/:orgId/credit/estimate`
  - Admin-scoped (`X-Admin-Key: tok_admin_*`): `/v1/admin/*`

---

## 4. Integrating with Your App

### Backend SDK (`@redbricksoftware/token-svc-sdk`)

```ts
import { createTokenSvcClient } from '@redbricksoftware/token-svc-sdk';

const tokens = createTokenSvcClient({
  baseUrl: process.env.TOKEN_SVC_URL!,
  adminKey: process.env.TOKEN_SVC_ADMIN_KEY!,
});
```

### Reverse Proxy for Browser UIs (`@redbricksoftware/token-svc-sdk/proxy`)

Do **not** expose `tok_admin_*` keys to browsers. Mount an authenticated reverse proxy in front of `token-svc`:

```ts
// Express / NestJS / Fastify (raw)
import { createNodeProxyHandler } from '@redbricksoftware/token-svc-sdk/proxy';

app.use(
  '/admin/token-svc',
  requireAdmin,
  createNodeProxyHandler({
    baseUrl: process.env.TOKEN_SVC_URL!,
    apiKey: process.env.TOKEN_SVC_ADMIN_KEY!,
    stripPrefix: '/admin/token-svc',
  }),
);
```

For Next.js App Router / Remix / Hono / Edge, use `createFetchProxyHandler` from `@redbricksoftware/token-svc-sdk/proxy`.

### Admin UI (`@redbricksoftware/token-svc-ui`)

- Non-Tailwind hosts: `import '@redbricksoftware/token-svc-ui/styles.css';` (preflight-free).
- Tailwind hosts: scan `node_modules/@redbricksoftware/token-svc-ui/dist`.
- Mount `<TokenSvcProvider config={{ baseUrl: '/admin/token-svc', apiStyle: 'direct', auth, onError }}>`.

---

## 5. Local Development & Verification

```bash
npm install
npm run typecheck
npm run build
npm run lint
npm test
npm run test:int   # requires Docker (testcontainers)
npm run test:e2e   # requires Docker (testcontainers)
npm run audit:gate
```
