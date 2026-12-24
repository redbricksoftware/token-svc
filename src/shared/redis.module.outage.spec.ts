import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { resetInProcessBuckets } from '../auth/throttler/in-process-limiter.js';
import { ThrottlerStorageRedis } from '../auth/throttler/throttler-storage-redis.js';
import { HealthController } from '../health/health.controller.js';
import { REDIS_CLIENT } from './redis.client.js';
import { RedisModule } from './redis.module.js';

/** Settles as 'hung' instead of waiting for a promise that may never settle. */
async function within<T>(ms: number, p: Promise<T>): Promise<T | 'hung'> {
  let timer: NodeJS.Timeout | undefined;
  const hung = new Promise<'hung'>((resolve) => (timer = setTimeout(() => resolve('hung'), ms)));
  return Promise.race([p, hung]).finally(() => clearTimeout(timer));
}

/**
 * The real shared client against a Redis that is not there: a closed port, and a
 * port that accepts connections and never answers (003-03, 017-01).
 */
describe('the throttler and a Redis that stops answering on an open connection', () => {
  const HANG_MS = 40;
  let now: number;
  let evals: number;
  let frozen: boolean;
  let storage: ThrottlerStorageRedis;
  const hit = () => storage.increment('k', 60_000, 10, 0, 'org');

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    resetInProcessBuckets();
    now = 1_000;
    evals = 0;
    frozen = true;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
    storage = new ThrottlerStorageRedis({
      status: 'ready',
      eval: () => {
        evals += 1;
        return frozen ? new Promise((_, reject) => setTimeout(() => reject(new Error('Command timed out')), HANG_MS)) : Promise.resolve([7, 60_000]);
      },
    } as unknown as Redis);
  });
  afterEach(() => jest.restoreAllMocks());

  it('one failure is remembered: the next requests do not wait for Redis', async () => {
    await hit();
    for (let i = 0; i < 20; i++) expect(await hit()).toMatchObject({ isBlocked: false });
    expect(evals).toBe(1);
  });

  it('after the interval one request tries again, and the others still do not wait', async () => {
    await hit();
    now += 5_000;
    await Promise.all(Array.from({ length: 10 }, hit));
    expect(evals).toBe(2);
  });

  it('uses Redis again as soon as it answers', async () => {
    await hit();
    frozen = false;
    expect(await hit()).toMatchObject({ totalHits: 1 }); // still remembered
    now += 5_000;
    expect(await hit()).toMatchObject({ totalHits: 7 });
    expect(await hit()).toMatchObject({ totalHits: 7 });
  });
});

describe('shared Redis client during an outage', () => {
  const previousUrl = process.env.REDIS_URL;
  const sockets = new Set<Socket>();
  let silent: Server;
  let module: TestingModule;
  let client: Redis;

  const listen = (server: Server): Promise<number> => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

  async function connectTo(kind: 'closed port' | 'silent server'): Promise<void> {
    silent = createServer((s) => {
      sockets.add(s);
      s.on('error', () => undefined);
    });
    const port = await listen(silent);
    if (kind === 'closed port') await new Promise((resolve) => silent.close(resolve));
    process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
    module = await Test.createTestingModule({ imports: [RedisModule] }).compile();
    client = module.get<Redis>(REDIS_CLIENT);
  }

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    resetInProcessBuckets();
  });

  afterEach(async () => {
    client.disconnect();
    sockets.forEach((s) => s.destroy());
    sockets.clear();
    await new Promise((resolve) => silent.close(resolve));
    process.env.REDIS_URL = previousUrl;
    jest.restoreAllMocks();
  });

  describe.each(['closed port', 'silent server'] as const)('%s', (kind) => {
    it('the throttler falls back to the in-process limiter at once', async () => {
      await connectTo(kind);
      const hit = await within(500, new ThrottlerStorageRedis(client).increment('k', 60_000, 10, 0, 'org'));
      expect(hit).toMatchObject({ totalHits: 1, isBlocked: false });
    });

    it('a command fails instead of waiting for Redis to come back', async () => {
      await connectTo(kind);
      await expect(within(3_500, client.get('k'))).rejects.toThrow();
    });

    it('readyz answers 503', async () => {
      await connectTo(kind);
      const health = new HealthController({ query: () => Promise.resolve([]) } as unknown as DataSource, client);
      await expect(within(3_500, health.readiness())).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('shutdown finishes, with commands still queued, and the client stops reconnecting', async () => {
      await connectTo(kind);
      const queued = client.get('k').catch(() => 'rejected');
      expect(await within(4_000, module.close())).not.toBe('hung');
      expect(await within(1_000, queued)).toBe('rejected');
      const attempts = jest.fn();
      client.on('connecting', attempts);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(attempts).not.toHaveBeenCalled();
    });
  });
});
