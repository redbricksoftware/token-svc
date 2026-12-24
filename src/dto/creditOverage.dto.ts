import type {
  CreditOverageDTO as SdkCreditOverageDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty } from '@nestjs/swagger';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditOverageStatusENUM } from '@redbricksoftware/token-svc-sdk/types';

/**
 * A postpaid true-up row. D's `PeriodCloseService.closePeriod`
 * writes these PENDING (idempotently, via ON CONFLICT (orgId, periodKey));
 * Workstream C's Stripe invoicing reads PENDING rows and stamps them INVOICED
 * with a `stripeInvoiceLineRef`.
 */
export class CreditOverageDTO implements SdkCreditOverageDTO {
  @ApiProperty() id!: string;
  @ApiProperty() orgId!: string;
  @ApiProperty() periodKey!: string;
  @ApiProperty() periodStart!: Date;
  @ApiProperty() periodEnd!: Date;
  @ApiProperty({ type: String }) overageCredits!: string;
  @ApiProperty({ enum: BillingModeENUM, enumName: 'BillingModeENUM' }) billingMode!: BillingModeENUM;
  @ApiProperty({ enum: CreditOverageStatusENUM, enumName: 'CreditOverageStatusENUM' }) status!: CreditOverageStatusENUM;
  @ApiProperty({ type: String, nullable: true }) stripeInvoiceLineRef!: string | null;
}
