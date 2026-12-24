import { CreditOverageStatusENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditOverageStatus.enum';

/** An end state of this service only: a person deleted the invoice item at Stripe, so the overage is not billed. */
export const DELETED_AT_STRIPE = 'DELETED_AT_STRIPE';

export const CREDIT_OVERAGE_STATUSES = [...Object.values(CreditOverageStatusENUM), DELETED_AT_STRIPE] as const;
export type CreditOverageStatus = CreditOverageStatusENUM | typeof DELETED_AT_STRIPE;
