/**
 * Parse a positive-integer env var, warning to stderr and falling back to the
 * default on anything invalid (unset, non-integer, <= 0).
 *
 * Writes to `process.stderr` directly (not a NestJS `Logger`) so it is safe to
 * call at module-decoration time, before Nest's DI container — and therefore
 * any app-context logger — exists (e.g. from inside a `@Module()` static
 * config block, or a top-level `const` computed at import time).
 *
 * Centralizes a pattern that was independently hand-duplicated (with drifting
 * defaults and warning behavior) across api-key.service.ts, api-key-throttler
 * .module.ts, budget-reservation-reaper.scheduler.ts, csv-http-stream.ts,
 * billing-delivery.service.ts, alert-delivery.service.ts, startup-reconciler
 * .service.ts, integrity-check.service.ts, signed-url.service.ts, and
 * otel-shutdown.ts (TOKSVC-QUAL-006).
 */
export function parsePositiveIntEnv(envKey: string, defaultValue: number): number {
  const raw = process.env[envKey];
  if (raw == null) return defaultValue;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    process.stderr.write(`[token-svc] WARNING: ${envKey}="${raw}" is not a positive integer — falling back to default ${defaultValue}.\n`);
    return defaultValue;
  }
  return parsed;
}
