import { Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import type { RedisOptions } from 'bullmq';

const MIN_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 5_000;

/**
 * The connection options of the BullMQ queues and the worker. They wait for Redis
 * without a limit while the app runs, but not once it stops: closing a queue sends
 * a last command, and with Redis down that command would wait forever and keep the
 * process alive. So from then on a lost connection is given up at its next attempt,
 * at most `MAX_RETRY_DELAY_MS` later. With Redis up, jobs in progress still finish.
 */
@Injectable()
export class BullConnection {
  private stopping = false;

  options(): RedisOptions & { url: string } {
    return {
      url: process.env.REDIS_URL!,
      maxRetriesPerRequest: null,
      retryStrategy: (attempt) => (this.stopping ? null : Math.min(Math.max(Math.exp(attempt), MIN_RETRY_DELAY_MS), MAX_RETRY_DELAY_MS)),
    };
  }

  /** Has to come before the worker and the queues are closed, see {@link BullConnectionStopModule}. */
  stop(): void {
    this.stopping = true;
  }
}

@Module({ providers: [BullConnection], exports: [BullConnection] })
export class BullConnectionModule {}

@Injectable()
class BullConnectionStop implements OnModuleDestroy {
  constructor(private readonly connection: BullConnection) {}

  onModuleDestroy(): void {
    this.connection.stop();
  }
}

/**
 * Nest stops global modules last, together with the modules that they inject from.
 * BullMQ's are global and inject BullConnection, so its own module stops too late.
 * This one must not be global, and nothing may inject from it.
 */
@Module({ imports: [BullConnectionModule], providers: [BullConnectionStop] })
export class BullConnectionStopModule {}
