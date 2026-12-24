import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { SEMRESATTRS_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { OTLP_TIMEOUT_MS, createOtelShutdownHandler } from './otel-shutdown.js';
import { withoutSecrets } from './tracing-redaction.js';

export function initTracing(serviceName: string): void {
  if (process.env.OTEL_ENABLED !== 'true') return;

  // Without `baggage`, which would hand the header of whoever called us on to every vendor.
  process.env.OTEL_PROPAGATORS ??= 'tracecontext';
  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [SEMRESATTRS_SERVICE_NAME]: serviceName,
    }),
    traceExporter: withoutSecrets(
      new OTLPTraceExporter({
        url: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4317',
        timeoutMillis: OTLP_TIMEOUT_MS,
      }),
    ),
    // Unset, the SDK would send metrics, too. Nobody reads any of token-svc.
    metricReaders: [],
    // Unset, the SDK would start an exporter for logs. Our logs do not go this way, and nothing
    // would take the secrets out of them. (runner-224-02)
    logRecordProcessors: [],
    instrumentations: [getNodeAutoInstrumentations()],
  });

  sdk.start();

  // Deduped, quiet flush on shutdown (see otel-shutdown.ts). Do NOT process.exit —
  // Nest's shutdown hooks own termination; this only flushes the span batch.
  const handler = createOtelShutdownHandler(() => sdk.shutdown());
  process.once('SIGTERM', handler);
  process.once('SIGINT', handler);
}
