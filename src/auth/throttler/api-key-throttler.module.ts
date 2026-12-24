import { Global, Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import { ApiKeyThrottlerGuard } from './api-key-throttler.guard.js';
import { ThrottlerStorageRedis } from './throttler-storage-redis.js';

const ONE_SECOND_MS = 1000;
const DEFAULT_ORG_RPS = 100;
const DEFAULT_ADMIN_RPS = 10;

/**
 * Wraps the Redis storage adapter in its own @Global module so that
 * ThrottlerModule.forRootAsync's `inject` (which resolves inside the
 * dynamic ThrottlerModule context) can locate it.
 */
@Global()
@Module({
  providers: [ThrottlerStorageRedis],
  exports: [ThrottlerStorageRedis],
})
class ThrottlerStorageRedisModule {}

/**
 * Per-API-key Redis-backed throttling.
 *
 * Two named throttlers are registered:
 *   - 'org'   — default 100 rps  (override via THROTTLE_ORG_RPS)
 *   - 'admin' — default 10  rps  (override via THROTTLE_ADMIN_RPS)
 *
 * Controllers apply `@SkipThrottle({ admin: true })` (org-scoped) or
 * `@SkipThrottle({ org: true })` (admin-scoped) so each route is bound to
 * exactly one named bucket. The factory captures env values at module init
 * — set `THROTTLE_*` env vars BEFORE bootstrapping the AppModule.
 */
@Module({
  imports: [
    ThrottlerStorageRedisModule,
    ThrottlerModule.forRootAsync({
      imports: [ThrottlerStorageRedisModule],
      useFactory: (storage: ThrottlerStorageRedis) => ({
        throttlers: [
          {
            name: 'org',
            ttl: ONE_SECOND_MS,
            limit: parsePositiveIntEnv('THROTTLE_ORG_RPS', DEFAULT_ORG_RPS),
          },
          {
            name: 'admin',
            ttl: ONE_SECOND_MS,
            limit: parsePositiveIntEnv('THROTTLE_ADMIN_RPS', DEFAULT_ADMIN_RPS),
          },
        ],
        storage,
      }),
      inject: [ThrottlerStorageRedis],
    }),
  ],
  providers: [ApiKeyThrottlerGuard],
  exports: [ApiKeyThrottlerGuard, ThrottlerModule],
})
export class ApiKeyThrottlerModule {}
