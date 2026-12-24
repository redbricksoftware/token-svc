import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../../src/shared/redis.client.js';

/** Test-only provider for the shared REDIS_CLIENT token. */
export function redisTestProvider() {
  return {
    provide: REDIS_CLIENT,
    useFactory: () => {
      const client = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
      // Tie client teardown to NestJS module.close() — ioredis Redis has no
      // OnModuleDestroy by default, so without this Jest reports
      // "Jest did not exit" because the TCP connection keeps the loop alive.
      (client as Redis & { onModuleDestroy?: () => Promise<void> }).onModuleDestroy = async () => {
        if (client.status !== 'end') {
          try {
            await client.quit();
          } catch {
            client.disconnect();
          }
        }
      };
      return client;
    },
  };
}
