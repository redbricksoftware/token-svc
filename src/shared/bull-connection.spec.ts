import { BullConnection } from './bull-connection.js';

describe('BullConnection', () => {
  const retry = (c: BullConnection, attempt: number) => c.options().retryStrategy!(attempt);

  it('keeps trying to reach Redis while the app runs, however long the outage', () => {
    const c = new BullConnection();
    expect([1, 2, 10, 100_000].map((attempt) => retry(c, attempt))).toEqual([1000, 1000, 5000, 5000]);
  });

  it('gives a lost connection up once the app stops, also for options handed out before', () => {
    const c = new BullConnection();
    const { retryStrategy } = c.options();
    c.onModuleDestroy();
    expect(retryStrategy!(1)).toBeNull();
  });
});
