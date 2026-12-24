# @redbricksoftware/token-svc

Standalone, authoritative LLM token usage, pricing catalog, credit ledger, alerting, and monthly billing export microservice.

## Ecosystem

- **Service (this repo):** `redbricksoftware/token-svc`
- **Shared DTOs & webhook helpers:** [`redbricksoftware/token-svc-shared-dto`](https://github.com/redbricksoftware/token-svc-shared-dto)
- **React UI & hooks:** [`redbricksoftware/token-svc-ui`](https://github.com/redbricksoftware/token-svc-ui)

## Documentation

- **[STANDALONE.md](./STANDALONE.md)** — Full deployment and API integration guide: Docker Compose quickstart, env vars, migrations, catalog & pricing setup, usage ingestion, credit policies/reservations, webhook signature verification, billing CSV exports, and wiring `token-svc-ui`.
- **[INTEGRATION_PROMPT.md](./INTEGRATION_PROMPT.md)** — Copy-paste prompt for an AI coding agent to integrate `@redbricksoftware/token-svc` into your application backend.

## Quickstart

```bash
cp .env.example .env
docker compose up -d
npm install
npm run migration:run
npm run build
npm run start:dev
```

Swagger UI (non-production): `http://localhost:3001/docs`

## Development

```bash
npm run typecheck
npm run build
npm run lint
npm test
```

## License

[MIT](./LICENSE)
