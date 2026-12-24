import { Logger } from '@nestjs/common';
import type { SchedulerRegistry } from '@nestjs/schedule';
import type { Redis } from 'ioredis';
import type { CreditReservationService } from '../services/credit-reservation.service.js';
import { CreditReservationReaperScheduler } from './credit-reservation-reaper.scheduler.js';

function makeDeps(opts?: { leaseAcquired?: boolean; released?: number }) {
  const redis = { set: jest.fn().mockResolvedValue(opts?.leaseAcquired === false ? null : 'OK'), eval: jest.fn().mockResolvedValue(1) };
  const reservations = { reconcileExpired: jest.fn().mockResolvedValue(opts?.released ?? 0) };
  const schedulerRegistry = { addInterval: jest.fn() };
  return { redis, reservations, schedulerRegistry };
}

function makeScheduler(deps: ReturnType<typeof makeDeps>): CreditReservationReaperScheduler {
  return new CreditReservationReaperScheduler(deps.redis as unknown as Redis, deps.reservations as unknown as CreditReservationService, deps.schedulerRegistry as unknown as SchedulerRegistry);
}

describe('CreditReservationReaperScheduler — TOK-BUG-002', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.CREDIT_RESERVATION_REAPER_INTERVAL_MS;
  });

  describe('run()', () => {
    it('acquires the leader lease and calls reconcileExpired when it wins', async () => {
      const deps = makeDeps({ released: 3 });
      const scheduler = makeScheduler(deps);

      const result = await scheduler.run();

      expect(deps.redis.set).toHaveBeenCalledWith(expect.stringContaining('credit-reservation-reaper'), expect.any(String), 'PX', expect.any(Number), 'NX');
      expect(deps.reservations.reconcileExpired).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ expired: 3 });
    });

    it('skips reconcileExpired when another pod already holds the lease', async () => {
      const deps = makeDeps({ leaseAcquired: false });
      const scheduler = makeScheduler(deps);

      const result = await scheduler.run();

      expect(deps.reservations.reconcileExpired).not.toHaveBeenCalled();
      expect(result).toEqual({ expired: 0 });
    });

    it('TOK-BUG-040: releases the lease when the sweep finishes, and sizes the TTL independently of the interval', async () => {
      process.env.CREDIT_RESERVATION_REAPER_INTERVAL_MS = '60000';
      const deps = makeDeps();
      const scheduler = makeScheduler(deps);
      scheduler.onModuleInit();
      const [, timer] = deps.schedulerRegistry.addInterval.mock.calls[0] as [string, NodeJS.Timeout];
      clearInterval(timer);

      await scheduler.run();

      const [, token, , ttlMs] = deps.redis.set.mock.calls[0] as [string, string, string, number, string];
      expect(ttlMs).toBe(60_000); // fixed lease window, no longer interval * 0.8
      // The explicit compare-and-delete release is what removes the old bind:
      // a sub-interval TTL lapsed mid-sweep, a super-interval one halved the cadence.
      expect(deps.redis.eval).toHaveBeenCalledWith(expect.stringContaining('del'), 1, 'cron-leader:credit-reservation-reaper', token);
    });
  });

  describe('onModuleInit()', () => {
    it('registers a leader-gated interval with SchedulerRegistry named credit-reservation-reaper', () => {
      process.env.CREDIT_RESERVATION_REAPER_INTERVAL_MS = '60000';
      const deps = makeDeps();
      const scheduler = makeScheduler(deps);

      scheduler.onModuleInit();

      expect(deps.schedulerRegistry.addInterval).toHaveBeenCalledTimes(1);
      const [name, timer] = deps.schedulerRegistry.addInterval.mock.calls[0] as [string, NodeJS.Timeout];
      expect(name).toBe('credit-reservation-reaper');
      clearInterval(timer);
    });

    it('uses the default 5-minute interval when the env var is unset', () => {
      const deps = makeDeps();
      const scheduler = makeScheduler(deps);
      const setInterval = jest.spyOn(global, 'setInterval');

      scheduler.onModuleInit();
      const [, timer] = deps.schedulerRegistry.addInterval.mock.calls[0] as [string, NodeJS.Timeout];
      clearInterval(timer);

      expect(setInterval).toHaveBeenCalledWith(expect.any(Function), 5 * 60 * 1000);
    });
  });
});
