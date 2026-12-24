# `@redbricksoftware/token-svc`

Standalone authoritative LLM token usage, pricing catalog, credit ledger, budget check, and billing export microservice (NestJS + TypeORM + PostgreSQL + Redis/BullMQ).

- **Lean core only:** zero `@kineticflux/*` dependencies (no Stripe, tier routing, flow-compute, or private notify bridge).
- **MIT licensed**, GitHub + Docker deployment (not published to npmjs).
- Wires all NestJS/Swagger/`class-validator` DTO classes in `src/dto/` directly against the plain TypeScript interfaces in [`@redbricksoftware/token-svc-sdk/types`](https://github.com/redbricksoftware/token-svc-sdk).

## Companion Repositories

- TypeScript SDK & reverse-proxy helpers: [`@redbricksoftware/token-svc-sdk`](https://github.com/redbricksoftware/token-svc-sdk)
- React Admin UI & hooks: [`@redbricksoftware/token-svc-ui`](https://github.com/redbricksoftware/token-svc-ui)

## Documentation

- [STANDALONE.md](./STANDALONE.md) — Docker quickstart, env vars, endpoints, SDK + proxy integration.
- [INTEGRATION_PROMPT.md](./INTEGRATION_PROMPT.md) — copy-paste agent prompt for integrating into your stack.

## Docker Quickstart

```bash
export ADMIN_BOOTSTRAP_KEY=$(openssl rand -hex 24)
export EXPORT_URL_SIGNING_KEY=$(openssl rand -hex 24)
export CURSOR_SIGNING_SECRET=$(openssl rand -hex 24)

docker compose up -d --build
docker compose run --rm token-svc npm run migration:run:prod
curl -sf http://localhost:3001/readyz
```

## Using with `@redbricksoftware/token-svc-sdk` & `@redbricksoftware/token-svc-ui`

- **Server / backend calls:** `createTokenSvcClient` from `@redbricksoftware/token-svc-sdk`.
- **Browser reverse proxy (never expose `tok_admin_*` keys to browsers):** `createNodeProxyHandler` (Express/NestJS/Fastify) or `createFetchProxyHandler` (Next.js/Remix/Hono/Edge) from `@redbricksoftware/token-svc-sdk/proxy`.
- **Admin UI:** `<AdminConsole />` from `@redbricksoftware/token-svc-ui` (with `@redbricksoftware/token-svc-ui/styles.css` for non-Tailwind hosts or Tailwind `@source`).

## Development

```bash
npm install
npm run typecheck
npm run build
npm run lint
npm test
npm run audit:gate
```

## License

[MIT](./LICENSE)
