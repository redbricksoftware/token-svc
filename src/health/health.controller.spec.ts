import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { HealthController } from './health.controller.js';

describe('HealthController.readiness', () => {
  let ds: { query: jest.Mock };
  let redis: { ping: jest.Mock };
  let controller: HealthController;

  beforeEach(() => {
    ds = { query: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };
    redis = { ping: jest.fn().mockResolvedValue('PONG') };
    controller = new HealthController(ds as unknown as DataSource, redis as unknown as Redis);
  });

  it('uses the injected REDIS_CLIENT (does not create a new connection)', async () => {
    const res = await controller.readiness();
    expect(res).toEqual({ status: 'ok' });
    expect(redis.ping).toHaveBeenCalledTimes(1);
  });

  it('on Redis failure throws a fixed message (no raw error leak) and logs the cause', async () => {
    const logSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    redis.ping.mockRejectedValue(new Error('ECONNREFUSED 10.0.0.5:6379 super secret topology'));

    await expect(controller.readiness()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await controller.readiness().catch((err: ServiceUnavailableException) => {
      expect(err.message).toBe('redis unavailable');
      expect(err.message).not.toContain('ECONNREFUSED');
      expect(err.message).not.toContain('10.0.0.5');
    });
    expect(logSpy).toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it('on DB failure throws a fixed message (no raw error leak)', async () => {
    const logSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    ds.query.mockRejectedValue(new Error('FATAL: password authentication failed for user "pg"'));

    // Guard rejection FIRST so the assertions below cannot pass vacuously if a
    // regression made readiness() resolve instead of throw on DB failure
    // (token-svc-05-F3 — mirrors the redis sibling test above).
    await expect(controller.readiness()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await controller.readiness().catch((err: ServiceUnavailableException) => {
      expect(err.message).toBe('database unavailable');
      expect(err.message).not.toContain('password');
    });
    logSpy.mockRestore();
  });
});
