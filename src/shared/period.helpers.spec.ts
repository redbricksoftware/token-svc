import { startOfDayUTC, startOfIsoWeekUTC, startOfMonthUTC, startOfYearUTC, getAllPeriodStarts, endOfPeriodUTC, ttlSecondsUntilEndOfPeriod } from './period.helpers.js';

describe('period.helpers', () => {
  it('startOfDayUTC truncates to 00:00:00.000Z', () => {
    expect(startOfDayUTC(new Date('2026-05-09T17:34:21.123Z')).toISOString()).toBe('2026-05-09T00:00:00.000Z');
  });

  it('startOfIsoWeekUTC returns Monday 00:00 UTC', () => {
    expect(startOfIsoWeekUTC(new Date('2026-05-09T17:00:00Z')).toISOString()).toBe('2026-05-04T00:00:00.000Z');
    expect(startOfIsoWeekUTC(new Date('2026-05-04T05:00:00Z')).toISOString()).toBe('2026-05-04T00:00:00.000Z');
    expect(startOfIsoWeekUTC(new Date('2026-05-10T23:59:59Z')).toISOString()).toBe('2026-05-04T00:00:00.000Z');
  });

  it('startOfMonthUTC returns 1st of month', () => {
    expect(startOfMonthUTC(new Date('2026-05-09T17:00:00Z')).toISOString()).toBe('2026-05-01T00:00:00.000Z');
  });

  it('startOfYearUTC returns Jan 1', () => {
    expect(startOfYearUTC(new Date('2026-05-09T17:00:00Z')).toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('getAllPeriodStarts returns all four', () => {
    const r = getAllPeriodStarts(new Date('2026-05-09T17:00:00Z'));
    expect(r.day.toISOString()).toBe('2026-05-09T00:00:00.000Z');
    expect(r.week.toISOString()).toBe('2026-05-04T00:00:00.000Z');
    expect(r.month.toISOString()).toBe('2026-05-01T00:00:00.000Z');
    expect(r.year.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('endOfPeriodUTC adds one period', () => {
    expect(endOfPeriodUTC('day', new Date('2026-05-09T00:00:00Z')).toISOString()).toBe('2026-05-10T00:00:00.000Z');
    expect(endOfPeriodUTC('week', new Date('2026-05-04T00:00:00Z')).toISOString()).toBe('2026-05-11T00:00:00.000Z');
    expect(endOfPeriodUTC('month', new Date('2026-05-01T00:00:00Z')).toISOString()).toBe('2026-06-01T00:00:00.000Z');
    expect(endOfPeriodUTC('year', new Date('2026-01-01T00:00:00Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('ttlSecondsUntilEndOfPeriod includes the buffer', () => {
    const now = new Date('2026-05-09T23:59:59Z');
    const ttl = ttlSecondsUntilEndOfPeriod('day', new Date('2026-05-09T00:00:00Z'), now, 3600);
    expect(ttl).toBeGreaterThan(3600);
    expect(ttl).toBeLessThan(3700);
  });
});
