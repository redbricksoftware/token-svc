import { isUsageIdemViolation } from './usage.service.js';

// Roulette L1 (2026-07-10): the idempotency-race recovery in record() must key on
// the SPECIFIC constraint (usage_events_idem_idx), not SQLSTATE 23505 alone — a
// future second unique constraint on usage_events would otherwise have its
// violations silently reinterpreted as idempotent replays.
describe('isUsageIdemViolation', () => {
  it('accepts a PG unique violation on usage_events_idem_idx', () => {
    expect(isUsageIdemViolation({ code: '23505', constraint: 'usage_events_idem_idx' })).toBe(true);
  });

  it('accepts the constraint carried on driverError (TypeORM QueryFailedError wrap shape)', () => {
    expect(isUsageIdemViolation({ code: '23505', driverError: { constraint: 'usage_events_idem_idx' } })).toBe(true);
  });

  it('rejects a unique violation on a different constraint', () => {
    expect(isUsageIdemViolation({ code: '23505', constraint: 'usage_events_pkey' })).toBe(false);
  });

  it('rejects a 23505 with no constraint name anywhere', () => {
    expect(isUsageIdemViolation({ code: '23505' })).toBe(false);
  });

  it('rejects a non-unique-violation error code', () => {
    expect(isUsageIdemViolation({ code: '23503', constraint: 'usage_events_idem_idx' })).toBe(false);
  });

  it('rejects non-object errors', () => {
    expect(isUsageIdemViolation(undefined)).toBe(false);
    expect(isUsageIdemViolation(null)).toBe(false);
    expect(isUsageIdemViolation('23505')).toBe(false);
  });
});
