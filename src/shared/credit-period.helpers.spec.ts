import { resolveBillingPeriod } from './credit-period.helpers.js';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditBillingPeriod.enum';

describe('resolveBillingPeriod', () => {
  it('monthly keys as YYYY-MM with month bounds', () => {
    const r = resolveBillingPeriod(CreditBillingPeriodENUM.MONTHLY, new Date('2026-07-15T10:00:00Z'));
    expect(r.periodKey).toBe('2026-07');
    expect(r.periodStart.toISOString()).toBe('2026-07-01T00:00:00.000Z');
    expect(r.periodEnd.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(r.nextPeriodKey).toBe('2026-08');
    expect(r.nextPeriodEnd.toISOString()).toBe('2026-09-01T00:00:00.000Z');
  });
  it('quarterly keys as YYYY-Qn with quarter bounds (Jul → Q3)', () => {
    const r = resolveBillingPeriod(CreditBillingPeriodENUM.QUARTERLY, new Date('2026-07-15T10:00:00Z'));
    expect(r.periodKey).toBe('2026-Q3');
    expect(r.periodStart.toISOString()).toBe('2026-07-01T00:00:00.000Z');
    expect(r.periodEnd.toISOString()).toBe('2026-10-01T00:00:00.000Z');
    expect(r.nextPeriodKey).toBe('2026-Q4');
  });
  it('annually keys as YYYY with year bounds and year rollover', () => {
    const r = resolveBillingPeriod(CreditBillingPeriodENUM.ANNUALLY, new Date('2026-11-30T10:00:00Z'));
    expect(r.periodKey).toBe('2026');
    expect(r.periodStart.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(r.periodEnd.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(r.nextPeriodKey).toBe('2027');
  });
  it('quarterly Q4 rolls the year (Q4 2026 → Q1 2027)', () => {
    const r = resolveBillingPeriod(CreditBillingPeriodENUM.QUARTERLY, new Date('2026-12-01T00:00:00Z'));
    expect(r.periodKey).toBe('2026-Q4');
    expect(r.nextPeriodKey).toBe('2027-Q1');
    expect(r.nextPeriodStart.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});
