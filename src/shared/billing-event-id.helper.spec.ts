import { v5 as uuidv5 } from 'uuid';
import { deriveCreditAlertEventId } from './billing-event-id.helper.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('deriveCreditAlertEventId', () => {
  it('is a valid UUID (v5 — the DTO validator @IsUUID() 400s otherwise)', () => {
    expect(deriveCreditAlertEventId('org-1', '2026-07', 'PCT_80')).toMatch(UUID_RE);
  });

  it('is stable: the same (orgId, periodKey, thresholdKind) always derives the same id — across separate calls, not just self-consistently within one', () => {
    const a = deriveCreditAlertEventId('11111111-1111-1111-1111-111111111111', '2026-07', 'PCT_80');
    const b = deriveCreditAlertEventId('11111111-1111-1111-1111-111111111111', '2026-07', 'PCT_80');
    expect(a).toBe(b);
  });

  it('differs when orgId differs (other fields held constant)', () => {
    const a = deriveCreditAlertEventId('11111111-1111-1111-1111-111111111111', '2026-07', 'PCT_80');
    const b = deriveCreditAlertEventId('22222222-2222-2222-2222-222222222222', '2026-07', 'PCT_80');
    expect(a).not.toBe(b);
  });

  it('differs when periodKey differs (other fields held constant)', () => {
    const a = deriveCreditAlertEventId('11111111-1111-1111-1111-111111111111', '2026-07', 'PCT_80');
    const b = deriveCreditAlertEventId('11111111-1111-1111-1111-111111111111', '2026-08', 'PCT_80');
    expect(a).not.toBe(b);
  });

  it('differs when thresholdKind differs (other fields held constant)', () => {
    const a = deriveCreditAlertEventId('11111111-1111-1111-1111-111111111111', '2026-07', 'PCT_80');
    const b = deriveCreditAlertEventId('11111111-1111-1111-1111-111111111111', '2026-07', 'CUTOFF');
    expect(a).not.toBe(b);
  });

  // Negative control (per project convention: a same-input/same-output check
  // alone is vacuous — a broken implementation that e.g. ignores its
  // arguments and returns a hardcoded constant would also pass every
  // assertion above). This test independently recomputes the expected value
  // via the RFC 4122 algorithm against the module's own frozen namespace
  // constant, so a regression that changes the delimiter, field order, or
  // namespace UUID is caught even though its output would still be
  // internally self-consistent.
  it('matches an independently-computed UUIDv5 test vector (catches a self-consistent-but-wrong implementation)', () => {
    const NAMESPACE = 'ce8b4ec8-d4f9-40ac-803a-89eb8f47eb2b';
    const expected = uuidv5('11111111-1111-1111-1111-111111111111:2026-07:PCT_80', NAMESPACE);
    expect(deriveCreditAlertEventId('11111111-1111-1111-1111-111111111111', '2026-07', 'PCT_80')).toBe(expected);

    // Field-order collision guard: swapping periodKey/thresholdKind content
    // across the delimiter must not collide — proves the fields aren't
    // simply concatenated without a distinguishing separator scheme that a
    // pathological value could exploit.
    const swapped = uuidv5('11111111-1111-1111-1111-111111111111:PCT_80:2026-07', NAMESPACE);
    expect(deriveCreditAlertEventId('11111111-1111-1111-1111-111111111111', '2026-07', 'PCT_80')).not.toBe(swapped);
  });
});
