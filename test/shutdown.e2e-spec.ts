// token-svc-903-01: a stop during a Redis outage must not wait for Redis to come
// back. main.ts turns SIGTERM into app.close(), so that is what has to finish.
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { AppModule } from '../src/app.module.js';
import { ensureCleanDb } from './helpers/ensureCleanDb.js';

const LIMIT_MS = 20_000; // the platform kills the process 30 s after SIGTERM

/** Passes connections on to the real Redis until `stop`, which leaves nothing listening. */
async function redisProxy(target: URL) {
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    const upstream = connect(Number(target.port || 6379), target.hostname);
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('error', () => s.destroy());
      s.on('close', () => sockets.delete(s));
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const stop = () => {
    server.close();
    for (const s of sockets) s.destroy();
  };
  return { url: `redis://127.0.0.1:${(server.address() as AddressInfo).port}`, stop };
}

describe('stopping the app', () => {
  const redisUrl = process.env.REDIS_URL!;
  let proxy: Awaited<ReturnType<typeof redisProxy>>;
  let app: INestApplication;

  beforeEach(async () => {
    await ensureCleanDb();
    proxy = await redisProxy(new URL(redisUrl));
    process.env.REDIS_URL = proxy.url;
    app = await NestFactory.create(AppModule, { logger: false });
    await app.init();
    await new Promise((r) => setTimeout(r, 500)); // the connections are up
  });

  afterEach(() => {
    process.env.REDIS_URL = redisUrl;
    proxy.stop();
  });

  // Some seconds into an outage the pauses between two attempts are at their longest.
  it.each([
    ['with Redis up', null],
    ['when Redis has just gone', 0],
    ['when Redis has been down for a while', 12_000],
  ])('finishes %s', async (_name, downFor) => {
    if (downFor !== null) {
      proxy.stop();
      await new Promise((r) => setTimeout(r, downFor));
    }
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const tooLong = new Promise<string>((r) => (timer = setTimeout(() => r('still running'), LIMIT_MS)));
    expect(await Promise.race([app.close().then(() => 'closed'), tooLong])).toBe('closed');
    clearTimeout(timer);
    expect(Date.now() - started).toBeLessThan(LIMIT_MS);
  });
});
