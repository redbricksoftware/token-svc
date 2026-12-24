/**
 * TOKSVC-PERF-005: main.ts's bootstrap() now calls `app.enableShutdownHooks()`
 * — without it, SIGTERM/SIGINT never triggered `app.close()`, so
 * onModuleDestroy/onApplicationShutdown never ran (RedisModule's quit(),
 * TypeORM's pool drain, BullMQ's Worker.close(), ScheduleModule's
 * interval/cron teardown), and with OTEL_ENABLED the process ignored SIGTERM
 * entirely until the orchestrator's grace period expired and sent SIGKILL.
 *
 * main.ts's bootstrap() is a self-invoking script — importing it here would
 * execute installProcessGuards() and a real NestFactory.create + app.listen()
 * against real Postgres/Redis env vars, exiting the process on failure. It
 * cannot be unit-tested directly. This instead proves the exact
 * mechanism the one-line fix activates, using providers shaped like our real
 * ones (a Redis-like onModuleDestroy hook mirroring redis.module.ts; a
 * SchedulerRegistry-registered interval mirroring
 * budget-reservation-reaper.scheduler.ts).
 *
 * We deliberately never emit a real SIGTERM/SIGINT: @nestjs/core's internal
 * signal handler re-raises the signal via `process.kill(process.pid, signal)`
 * after running cleanup, which would terminate the jest worker. Instead we
 * assert (a) enableShutdownHooks() registers the listener that would receive
 * that signal, and (b) app.close() — the exact call that listener invokes —
 * runs our real cleanup shape.
 */
import type { INestApplication } from '@nestjs/common';
import { Injectable, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';

class FakeRedisLikeProvider implements OnModuleDestroy {
  quit = jest.fn().mockResolvedValue(undefined);
  async onModuleDestroy(): Promise<void> {
    await this.quit();
  }
}

@Injectable()
class FakeReaperScheduler implements OnModuleInit {
  constructor(private readonly schedulerRegistry: SchedulerRegistry) {}
  onModuleInit(): void {
    const timer = setInterval(() => undefined, 60_000);
    timer.unref();
    this.schedulerRegistry.addInterval('fake-reaper', timer);
  }
}

describe('app.enableShutdownHooks() (TOKSVC-PERF-005)', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    // Never let a signal listener registered by enableShutdownHooks() leak
    // into other spec files sharing this jest worker process.
    // unsubscribeFromProcessSignals is `protected` on NestApplicationContext —
    // not part of the public INestApplication type — but is exactly the
    // supported teardown call for tests like this one.
    (app as unknown as { unsubscribeFromProcessSignals?: () => void } | undefined)?.unsubscribeFromProcessSignals?.();
    if (app) await app.close();
    app = undefined;
  });

  it('registers a process shutdown-signal listener that was not there before', async () => {
    const before = process.listenerCount('SIGTERM');

    const moduleRef = await Test.createTestingModule({ providers: [] }).compile();
    app = moduleRef.createNestApplication();
    app.enableShutdownHooks();

    expect(process.listenerCount('SIGTERM')).toBeGreaterThan(before);
  });

  it('the close() path a SIGTERM would trigger runs onModuleDestroy and clears our scheduled interval', async () => {
    const redisLike = new FakeRedisLikeProvider();

    @Module({
      imports: [ScheduleModule.forRoot()],
      providers: [{ provide: FakeRedisLikeProvider, useValue: redisLike }, FakeReaperScheduler],
    })
    class TestModule {}

    const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
    app = moduleRef.createNestApplication();
    app.enableShutdownHooks();
    await app.init();

    const schedulerRegistry = app.get(SchedulerRegistry);
    expect(schedulerRegistry.getIntervals()).toContain('fake-reaper');

    await app.close();

    expect(redisLike.quit).toHaveBeenCalledTimes(1);
    expect(schedulerRegistry.getIntervals()).not.toContain('fake-reaper');
  });
});
