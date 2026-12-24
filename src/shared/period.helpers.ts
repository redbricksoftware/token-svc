export type PeriodType = 'day' | 'week' | 'month' | 'year';

export function startOfDayUTC(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function startOfIsoWeekUTC(d: Date): Date {
  const day = startOfDayUTC(d);
  const isoIdx = (day.getUTCDay() + 6) % 7;
  day.setUTCDate(day.getUTCDate() - isoIdx);
  return day;
}

export function startOfMonthUTC(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

export function startOfYearUTC(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
}

export function getAllPeriodStarts(d: Date): Record<PeriodType, Date> {
  return {
    day: startOfDayUTC(d),
    week: startOfIsoWeekUTC(d),
    month: startOfMonthUTC(d),
    year: startOfYearUTC(d),
  };
}

export function endOfPeriodUTC(periodType: PeriodType, periodStart: Date): Date {
  const d = new Date(periodStart);
  switch (periodType) {
    case 'day':
      d.setUTCDate(d.getUTCDate() + 1);
      return d;
    case 'week':
      d.setUTCDate(d.getUTCDate() + 7);
      return d;
    case 'month':
      d.setUTCMonth(d.getUTCMonth() + 1);
      return d;
    case 'year':
      d.setUTCFullYear(d.getUTCFullYear() + 1);
      return d;
  }
}

export function ttlSecondsUntilEndOfPeriod(periodType: PeriodType, periodStart: Date, now: Date = new Date(), bufferSeconds = 3600): number {
  const end = endOfPeriodUTC(periodType, periodStart);
  return Math.max(60, Math.ceil((end.getTime() - now.getTime()) / 1000) + bufferSeconds);
}
