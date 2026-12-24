import type { Repository } from 'typeorm';
import { CreditPolicyService } from './credit-policy.service.js';
import { CreditCheckUnavailableException } from '../exceptions/creditCheckUnavailable.exception.js';
import type { OrgCreditPolicy } from '../../organizations/entities/org-credit-policy.entity.js';

function pgError(code: string, message = 'pg error'): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

describe('CreditPolicyService.getForOrg (unit)', () => {
  function makeSvc(findOne: jest.Mock) {
    const repo = { findOne } as unknown as Repository<OrgCreditPolicy>;
    return new CreditPolicyService(repo);
  }

  it('returns the default unmetered policy when no row exists (unchanged behavior)', async () => {
    const svc = makeSvc(jest.fn().mockResolvedValue(null));
    const resolved = await svc.getForOrg('org-1');
    expect(resolved.isDefault).toBe(true);
    expect(resolved.allotmentCredits).toBe(0n);
  });

  // RES-TOK-3: this is the FIRST DB read on both CreditGateService.creditVerdict
  // and CreditReservationService.reserve()'s call paths — the audit's explicit
  // credit-policy.service.ts:80-100 line reference.
  it('surfaces an infra-class DB failure as CreditCheckUnavailableException (503 CREDIT_CHECK_UNAVAILABLE)', async () => {
    const svc = makeSvc(jest.fn().mockRejectedValue(pgError('08006', 'connection failure')));
    await expect(svc.getForOrg('org-1')).rejects.toBeInstanceOf(CreditCheckUnavailableException);
  });

  it('rethrows a query/constraint error UNCHANGED (stays an unclassified 500 downstream)', async () => {
    const constraintErr = pgError('42601', 'syntax error');
    const svc = makeSvc(jest.fn().mockRejectedValue(constraintErr));
    await expect(svc.getForOrg('org-1')).rejects.toBe(constraintErr);
  });
});
