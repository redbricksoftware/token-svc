import { Logger, HttpException, HttpStatus, BadRequestException } from '@nestjs/common';
import { translateCreditDbError } from './creditDbError.helper.js';
import { CreditCheckUnavailableException, CREDIT_CHECK_UNAVAILABLE_CODE } from '../exceptions/creditCheckUnavailable.exception.js';

function fakeLogger(): jest.Mocked<Pick<Logger, 'error'>> {
  return { error: jest.fn() } as unknown as jest.Mocked<Pick<Logger, 'error'>>;
}

describe('translateCreditDbError (RES-TOK-3)', () => {
  it('rethrows an already-HttpException UNCHANGED (never double-wraps or logs)', () => {
    const logger = fakeLogger();
    const original = new BadRequestException('bad amount');

    expect(() => translateCreditDbError(original, logger as unknown as Logger, 'gate.creditVerdict')).toThrow(original);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('a nested CreditCheckUnavailableException (from an inner call this wraps) passes through unchanged, not re-logged', () => {
    const logger = fakeLogger();
    const inner = new CreditCheckUnavailableException(new Error('db down'));

    try {
      translateCreditDbError(inner, logger as unknown as Logger, 'gate.creditVerdict');
      throw new Error('expected translateCreditDbError to throw');
    } catch (e) {
      expect(e).toBe(inner);
    }
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('an infra-class DB error is logged and rethrown as CreditCheckUnavailableException (503)', () => {
    const logger = fakeLogger();
    const infraErr = Object.assign(new Error('connection failure'), { code: '08006' });

    try {
      translateCreditDbError(infraErr, logger as unknown as Logger, 'reservation.reserve');
      throw new Error('expected translateCreditDbError to throw');
    } catch (e) {
      expect(e).toBeInstanceOf(CreditCheckUnavailableException);
      expect(e).toBeInstanceOf(HttpException);
      expect((e as HttpException).getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      const body = (e as HttpException).getResponse() as { code: string };
      expect(body.code).toBe(CREDIT_CHECK_UNAVAILABLE_CODE);
    }
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][0]).toContain('reservation.reserve');
    expect(logger.error.mock.calls[0][0]).toContain('infra-class DB failure');
  });

  it('a non-infra Error (query/constraint bug) is rethrown UNCHANGED, no log — stays an unclassified 500', () => {
    const logger = fakeLogger();
    const queryBug = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });

    expect(() => translateCreditDbError(queryBug, logger as unknown as Logger, 'policy.getForOrg')).toThrow(queryBug);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('a non-Error thrown value is rethrown unchanged (identity-preserved)', () => {
    const logger = fakeLogger();
    try {
      translateCreditDbError('a string throw', logger as unknown as Logger, 'policy.getForOrg');
      throw new Error('expected translateCreditDbError to throw');
    } catch (e) {
      expect(e).toBe('a string throw');
    }
    expect(logger.error).not.toHaveBeenCalled();
  });
});
