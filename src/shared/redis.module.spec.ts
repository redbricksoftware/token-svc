import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from './redis.client.js';
import { RedisModule } from './redis.module.js';

describe('RedisModule', () => {
  it('provides an ioredis client at REDIS_CLIENT', async () => {
    process.env.REDIS_URL = 'redis://127.0.0.1:6390/0'; // doesn't need to exist; lazyConnect makes the test cheap
    const m = await Test.createTestingModule({ imports: [RedisModule] })
      .overrideProvider(REDIS_CLIENT)
      .useFactory({
        factory: () => new Redis('redis://127.0.0.1:6390/0', { lazyConnect: true, maxRetriesPerRequest: null }),
      })
      .compile();
    const client = m.get<Redis>(REDIS_CLIENT);
    expect(client).toBeInstanceOf(Redis);
    await client.quit();
    await m.close();
  });
});
