import * as grpc from '@grpc/grpc-js';

/** A collector of traces, metrics and logs, as Jaeger is one. `sent()` is all that came, as text. */
export async function startOtelCollector() {
  let sent = '';
  const raw = (b: Buffer) => b;
  const server = new grpc.Server();
  for (const [signal, service] of [
    ['trace', 'TraceService'],
    ['metrics', 'MetricsService'],
    ['logs', 'LogsService'],
  ]) {
    const path = `/opentelemetry.proto.collector.${signal}.v1.${service}/Export`;
    server.addService(
      { Export: { path, requestStream: false, responseStream: false, requestSerialize: raw, requestDeserialize: raw, responseSerialize: raw, responseDeserialize: raw } },
      {
        Export: (call: { request: Buffer }, done: (e: null, b: Buffer) => void) => {
          sent += call.request.toString('latin1');
          done(null, Buffer.alloc(0));
        },
      },
    );
  }
  const port = await new Promise<number>((ok, no) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? no(e) : ok(p))));
  return { url: `http://127.0.0.1:${port}`, sent: () => sent, stop: () => server.forceShutdown() };
}
