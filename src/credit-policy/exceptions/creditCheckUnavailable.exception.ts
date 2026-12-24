import { HttpException, HttpStatus } from '@nestjs/common';

export const CREDIT_CHECK_UNAVAILABLE_CODE = 'CREDIT_CHECK_UNAVAILABLE';

/**
 * RES-TOK-3: thrown when an infra-class Postgres failure (connection lost,
 * pool exhausted, a statement cut off by statement_timeout — see
 * db-infra-error.classifier.ts) prevents CreditPolicyService/CreditGateService/
 * CreditReservationService from resolving a credit verdict — as opposed to a
 * query/constraint bug, which stays an unclassified 500 (retrying a
 * genuinely malformed query would just fail the same way again).
 *
 * 503, mirroring svc's own BudgetGateUnavailableException (the sibling error
 * for "svc couldn't even REACH token-svc" — see svc/src/budget/exceptions/
 * budgetGateUnavailable.exception.ts): this is the one-hop-further-in
 * counterpart, "token-svc reached Postgres and Postgres itself is
 * unavailable". Nothing about the ORG is wrong, so 503 (not 422) is what
 * makes retry semantics correct for every intermediary. svc's BudgetGate
 * already funnels ANY thrown/rejected token-svc call through its
 * DegradedPosture ('allow'/'deny') machinery regardless of status code, so a
 * clean, distinct 503+code here mainly improves observability/intent on the
 * wire (vs an opaque generic 500) rather than changing svc's fail-open/
 * fail-closed behavior, which is unaffected either way.
 */
export class CreditCheckUnavailableException extends HttpException {
  constructor(cause?: unknown) {
    super(
      {
        code: CREDIT_CHECK_UNAVAILABLE_CODE,
        message: 'Credit check is temporarily unavailable — please retry.',
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
    if (cause instanceof Error && cause.stack) {
      this.stack = `${this.stack}\nCaused by: ${cause.stack}`;
    }
  }
}
