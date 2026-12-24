/** runner-224-02: what leaves token-svc as traces, from the real initTracing to a real collector. */
import { jest } from '@jest/globals';
import { logs, metrics, propagation, trace } from '@opentelemetry/api';
import { startOtelCollector } from '../test-support/otelCollector.js';

const KEYS = { path: 'path-key-7012345678', query: 'query-key-8f7e6d', error: 'error-key-1a2b3c', statement: 'statement-key-5d6e7f', log: 'log-key-9d8c7b' };

it('no key of an address, a query or an error text leaves, but the route and the server do', async () => {
  const collector = await startOtelCollector();
  const before = { ...process.env };
  const flush: Array<() => void> = [];
  const once = jest.spyOn(process, 'once').mockImplementation(((event: string, handler: () => void) => {
    if (event === 'SIGTERM') flush.push(handler);
    return process;
  }) as never);
  try {
    Object.assign(process.env, { OTEL_ENABLED: 'true', OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc', OTEL_NODE_RESOURCE_DETECTORS: 'none', OTEL_EXPORTER_OTLP_ENDPOINT: collector.url });
    const { initTracing } = await import('./tracing.js');
    initTracing('kf-token-svc');
    // Without `baggage`: that of whoever called us goes to no vendor.
    expect(propagation.fields().sort()).toEqual(['traceparent', 'tracestate']);
    metrics.getMeter('t').createHistogram('own.metric').record(1);
    logs.getLogger('t').emit({ body: KEYS.log });
    const span = trace.getTracer('t').startSpan('own.work');
    span.setAttributes({ 'http.route': '/webhooks/:token', 'server.address': 'vendor.invalid', 'url.path': `/webhooks/${KEYS.path}`, 'url.full': `https://vendor.invalid/${KEYS.path}?api_key=${KEYS.query}`, 'db.statement': `SELECT '${KEYS.statement}'` });
    span.recordException(new Error(`refused ${KEYS.error}`));
    span.setStatus({ code: 2, message: `refused ${KEYS.error}` });
    span.end();
    flush.forEach((handler) => handler());
    for (let i = 0; i < 100 && !collector.sent(); i++) await new Promise((done) => setTimeout(done, 50));
    await new Promise((done) => setTimeout(done, 500)); // for a metric, which would come right after
  } finally {
    once.mockRestore();
    process.env = before;
    collector.stop();
  }
  for (const known of ['own.work', 'http.route', '/webhooks/:token', 'vendor.invalid']) expect(collector.sent()).toContain(known);
  expect(collector.sent()).not.toContain('own.metric'); // nobody reads metrics of token-svc
  for (const key of Object.values(KEYS)) expect(collector.sent()).not.toContain(key);
}, 30_000);
