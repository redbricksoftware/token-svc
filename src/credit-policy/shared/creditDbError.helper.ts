import { HttpException, type Logger } from '@nestjs/common';
import { isInfraDbError } from '../../shared/db-infra-error.classifier.js';
import { CreditCheckUnavailableException } from '../exceptions/creditCheckUnavailable.exception.js';

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * RES-TOK-3: the single translation point CreditPolicyService.getForOrg,
 * CreditGateService.creditVerdict, and CreditReservationService.reserve()
 * funnel a caught DB error through.
 *
 * - Already an HttpException (e.g. a validation BadRequestException, or a
 *   CreditCheckUnavailableException already thrown by an inner call this
 *   method wraps — CreditPolicyService.getForOrg is itself wrapped this
 *   way) — rethrown UNCHANGED. Never double-wrap or double-log.
 * - An infra-class DB error (isInfraDbError) — logged with a stable,
 *   greppable/alertable prefix and re-thrown as CreditCheckUnavailableException
 *   (503 CREDIT_CHECK_UNAVAILABLE).
 * - Anything else (a query/constraint bug) — rethrown UNCHANGED, so it stays
 *   an unclassified 500 via GlobalExceptionFilter exactly as before this fix.
 *
 * Always throws — the `never` return type lets call sites use it as the
 * entire body of a catch block without a redundant `throw` keyword.
 */
export function translateCreditDbError(err: unknown, logger: Logger, label: string): never {
  if (err instanceof HttpException) throw err;
  if (isInfraDbError(err)) {
    logger.error(`token_svc.credit.${label} infra-class DB failure — surfacing 503 CREDIT_CHECK_UNAVAILABLE: ${describeError(err)}`, err instanceof Error ? err.stack : undefined);
    throw new CreditCheckUnavailableException(err);
  }
  throw err;
}
