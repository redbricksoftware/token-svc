/**
 * OpenTelemetry bootstrap — loaded via `node --import ./dist/instrument.js`
 * (see package.json `start:prod` / `start:dev`).
 *
 * TOKSVC-ARCH-007: under native ESM, every `import` in main.ts is hoisted and
 * evaluated before any top-level statement, so calling `initTracing()` from
 * inside main.ts (the previous pattern here) registers the auto-instrumentation
 * hooks AFTER the instrumented libraries (pg, http, ioredis, express, …) —
 * pulled in transitively through app.module.js — are already loaded, too late
 * to patch them. Loading this module with `--import` runs it before the main
 * module graph is evaluated, so OTEL registers its require-in-the-middle (CJS)
 * and import-in-the-middle (ESM) hooks first and instrumentation lands
 * correctly. Matches the pattern already standardized for svc (and the
 * workspace's native-ESM playbook).
 *
 * `initTracing` itself early-returns unless `OTEL_ENABLED === 'true'`, so when
 * OTEL is off (the default) this bootstrap is a no-op.
 */
import { initTracing } from './tracing.js';

initTracing('kf-token-svc');
