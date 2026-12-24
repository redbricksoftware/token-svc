import { Global, Logger, Module } from '@nestjs/common';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from './redis.client.js';

// ioredis's Redis has no built-in NestJS lifecycle hook. NestJS calls
// `onModuleDestroy` on any provider instance that exposes it, so we attach one
// at construction (mirrors test/helpers/redis-test-provider.ts) — without it a
// graceful shutdown leaves the TCP connection open and the process never exits.
type ManagedRedis = Redis & { onModuleDestroy?: () => Promise<void> };

@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      useFactory: (): Redis => {
        const logger = new Logger('RedisClient');
        const client: ManagedRedis = new Redis(process.env.REDIS_URL!, {
          // Fail commands during an outage instead of queueing them until Redis is
          // back: callers have a fallback, but only for an error. The first limit
          // covers a refused connection, the second a Redis that does not answer.
          // A command that timed out after it was sent may still be applied.
          // BullMQ needs `null` here, but it uses its own connection (bull-connection.ts).
          maxRetriesPerRequest: 3,
          commandTimeout: 2_000,
          lazyConnect: false,
        });
        // ioredis emits 'error' on connection drops; if nothing is listening it
        // becomes an unhandledRejection / process crash. Log and let ioredis
        // handle reconnection — never throw here.
        client.on('error', (err: Error) => {
          logger.error(`Redis client error: ${err.message}`);
        });
        client.onModuleDestroy = async () => {
          if (client.status !== 'end') {
            // quit() is a command too, so the limits above bound it.
            try {
              await client.quit();
            } catch {
              client.disconnect();
            }
          }
        };
        return client;
      },
    },
  ],
  exports: [REDIS_CLIENT],
})
export class RedisModule {}
