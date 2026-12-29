---
title: Tell BullMQ to stop waiting for Redis from a module nothing injects from
author: Bryced
date: 2026-12-29
branch: main
cost: { minutes: 52, tokens: 547991 }
id: l-8b256c92
scope: repo
status: active
src: agent
touches:
  - mcp-app/package-lock.json
  - mcp-app/package.json
  - mcp-app/src/vite-env.d.ts
  - package-lock.json
  - package.json
  - src/ai/mcp-app/assets/config-studio.html
  - src/shared/bull-connection.ts
  - test/shutdown.e2e-spec.ts
---

## Decided
- With Redis down, the BullMQ connections are told to give up by a separate module that nothing injects from and that is not global. NestJS 12.8 runs the shutdown hooks of a global module together with those of the modules it injects from, so the provider that BullMQ's global module injects now stops last, too late to end a queue's final command, and `app.close()` never returned.
In the code: `BullConnectionStopModule` in `src/shared/bull-connection.ts`, imported next to `BullModule.forRootAsync`; the check is `test/shutdown.e2e-spec.ts` ("finishes when Redis has been down for a while").
## Tried and ruled out
- Blaming BullMQ 6.9.7 or ioredis 6.2: the old code passes with both. NestJS 12.7.6 passes and 12.8.0 fails.
- Holding NestJS at 12.7: the hook order was never something to rely on, and the hold would block every later update.
## Watch out
- Do not inject anything from the stop module, and do not make it global: either one moves it back to the end of the shutdown.
