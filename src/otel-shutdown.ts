/**
 * OTEL graceful-shutdown helper (pure — no @opentelemetry imports, so it is
 * cheap and safe to unit-test without booting the SDK).
 *
 * `createOtelShutdownHandler` returns a deduped, best-effort SIGTERM/SIGINT
 * handler. The `shuttingDown` latch guarantees the SDK flush runs at most once
 * even when both signals fire OR a `--watch` restart re-delivers SIGTERM (the
 * cause of the DUPLICATE "OTEL SDK shutdown failed" logs in local dev). A failed
 * flush — e.g. no collector listening on :4317 — logs a SINGLE line (gRPC code +
 * message), never the full multi-line stack, and never rethrows: Nest's own
 * shutdown hooks own process termination; this only flushes buffered spans.
 */
import { parsePositiveIntEnv } from './shared/env-int.helper.js';

/**
 * Per-export timeout (ms) for the OTLP exporters' force-flush. Uses
 * parsePositiveIntEnv (TOKSVC-QUAL-006) rather than `Number(...) || 5000` —
 * the old `||` fallback silently coerced an explicit `0` (and any NaN) to the
 * default without a warning, and OTEL_EXPORTER_OTLP_TIMEOUT was not even
 * declared in config/env.validation.ts's schema.
 */
export const OTLP_TIMEOUT_MS = parsePositiveIntEnv('OTEL_EXPORTER_OTLP_TIMEOUT', 5000);

type WarnFn = (message: string, meta: Record<string, unknown>) => void;

// Loaded via `node --import ./dist/instrument.js` (see src/instrument.ts), before Nest
// boots — no KFLogger DI container exists yet, so console is the only channel available.
// eslint-disable-next-line no-console -- pre-boot fallback, see comment above
const defaultWarn: WarnFn = (message, meta) => console.warn(message, meta);

export function createOtelShutdownHandler(shutdownFn: () => Promise<void>, warn: WarnFn = defaultWarn): () => void {
  let shuttingDown = false;
  return () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdownFn().catch((err: unknown) => {
      const e = err as { code?: unknown; message?: unknown };
      warn('[tracing] OTEL SDK shutdown flush failed — traces may be dropped', {
        code: e?.code,
        detail: e?.message,
      });
    });
  };
}
