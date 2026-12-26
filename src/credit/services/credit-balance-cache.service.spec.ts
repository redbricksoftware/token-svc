import type { Redis } from 'ioredis';
import { CreditBalanceCacheService } from './credit-balance-cache.service.js';

describe('CreditBalanceCacheService', () => {
  const periodStarts = {
    day: new Date('2026-01-15T00:00:00.000Z'),
    week: new Date('2026-01-12T00:00:00.000Z'),
    month: new Date('2026-01-01T00:00:00.000Z'),
    year: new Date('2026-01-01T00:00:00.000Z'),
  };

  function makeRedis(overrides: Record<string, unknown> = {}) {
    return {
      on: jest.fn(),
      scanStream: jest.fn(),
      del: jest.fn().mockResolvedValue(0),
      mget: jest.fn().mockResolvedValue([null, null, null, null]),
      set: jest.fn().mockResolvedValue('OK'),
      eval: jest.fn().mockResolvedValue(1),
      ...overrides,
    } as unknown as Redis;
  }

  it('registers error listener on redis client', () => {
    const on = jest.fn();
    new CreditBalanceCacheService(makeRedis({ on }));
    expect(on).toHaveBeenCalledWith('error', expect.any(Function));
    const handler = on.mock.calls[0][1] as (err: unknown) => void;
    expect(() => handler(new Error('redis blip'))).not.toThrow();
  });

  it('clearOrg deletes all scanned keys and skips del when empty', async () => {
    async function* streamWithKeys() {
      yield ['crspent:o1:day:a', 'crspent:o1:month:b'];
    }
    const del = jest.fn().mockResolvedValue(2);
    const svc = new CreditBalanceCacheService(makeRedis({ scanStream: jest.fn().mockReturnValue(streamWithKeys()), del }));
    await svc.clearOrg('o1');
    expect(del).toHaveBeenCalledWith(['crspent:o1:day:a', 'crspent:o1:month:b']);

    async function* emptyStream() {
      yield [];
    }
    const del2 = jest.fn();
    const svc2 = new CreditBalanceCacheService(makeRedis({ scanStream: jest.fn().mockReturnValue(emptyStream()), del: del2 }));
    await svc2.clearOrg('o1');
    expect(del2).not.toHaveBeenCalled();
  });

  it('getSpentMicro maps null to null and numeric strings to bigint', async () => {
    const mget = jest.fn().mockResolvedValue(['10', null, '300', '99999999999999']);
    const svc = new CreditBalanceCacheService(makeRedis({ mget }));
    const res = await svc.getSpentMicro('o1', periodStarts);
    expect(res).toEqual({
      day: 10n,
      week: null,
      month: 300n,
      year: 99999999999999n,
    });
  });

  it('setIfAbsent writes with EX and NX', async () => {
    const set = jest.fn().mockResolvedValue('OK');
    const svc = new CreditBalanceCacheService(makeRedis({ set }));
    await svc.setIfAbsent('o1', 'month', periodStarts.month, 500n, new Date('2026-01-10T00:00:00.000Z'));
    expect(set).toHaveBeenCalledWith(
      'crspent:o1:month:2026-01-01T00:00:00.000Z',
      '500',
      'EX',
      expect.any(Number),
      'NX',
    );
  });

  it('setBalance returns boolean from atomic CAS Lua eval', async () => {
    const evalFn = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const svc = new CreditBalanceCacheService(makeRedis({ eval: evalFn }));
    expect(await svc.setBalance('o1', 'month', periodStarts.month, null, 200n)).toBe(true);
    expect(evalFn).toHaveBeenLastCalledWith(
      expect.stringContaining('SET_IF_MATCH_LUA'.includes('x') ? '' : 'GET'),
      1,
      'crspent:o1:month:2026-01-01T00:00:00.000Z',
      '',
      '200',
      expect.any(String),
    );
    expect(await svc.setBalance('o1', 'month', periodStarts.month, '100', 200n)).toBe(false);
  });

  it('incrBy executes atomic INCRBY+EXPIRE Lua script for all four periods', async () => {
    const evalFn = jest.fn().mockResolvedValue(1);
    const svc = new CreditBalanceCacheService(makeRedis({ eval: evalFn }));
    await svc.incrBy('o1', periodStarts, 42n);
    expect(evalFn).toHaveBeenCalledTimes(4);
    expect(evalFn).toHaveBeenCalledWith(expect.stringContaining('INCRBY'), 1, expect.stringContaining('crspent:o1:day:'), '42', expect.any(String));
  });
});
