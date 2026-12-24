import type {
  CreditVerdictDTO as SdkCreditVerdictDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNumberString, IsOptional, Matches } from 'class-validator';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditCapWindowENUM } from '@redbricksoftware/token-svc-sdk/types';
import { TokenBudgetBlockerENUM } from '@redbricksoftware/token-svc-sdk/types';

/**
 * Credit-denominated verdict.
 * All bigint quantities are stringified at the response boundary, mirroring
 * `CreditBalanceDTO` (../credit/creditBalance.dto.ts). `remainingCredits` may
 * be a negative string once postpaid spend runs into the overage cap.
 */
export class CreditVerdictDTO implements SdkCreditVerdictDTO {
  @ApiProperty({ description: 'True when the org has an org_credit_policy row or any live grant; false means nothing to enforce.', type: Boolean })
  configured!: boolean;

  @ApiProperty({ description: 'True when spentCredits is under effectiveLimitCredits for the current billing period.', type: Boolean })
  canProceed!: boolean;

  @ApiProperty({ enum: TokenBudgetBlockerENUM, enumName: 'TokenBudgetBlockerENUM', nullable: true, description: 'CREDITS when over the credit limit; null otherwise.' })
  blockedBy!: TokenBudgetBlockerENUM | null;

  // Which spend window actually bound the refusal, so the UI and callers can
  // explain why instead of showing a generic "out of credits" message. Set only
  // when blockedBy === CREDITS. Optional so consumers pinned to an older
  // shared-dto keep typechecking while the release rolls out.
  @ApiPropertyOptional({ enum: CreditCapWindowENUM, enumName: 'CreditCapWindowENUM', nullable: true, description: 'DAY/WEEK when a velocity cap bound the refusal, PERIOD when the billing-period credit limit did; null when not credit-blocked.' })
  boundWindow?: CreditCapWindowENUM | null;

  @ApiProperty({ enum: BillingModeENUM, enumName: 'BillingModeENUM' })
  billingMode!: BillingModeENUM;

  @ApiProperty({ description: 'Configured allotment for the current period, BIGINT-safe stringified.', example: '1000' })
  @IsNumberString({ no_symbols: true })
  allotmentCredits!: string;

  @ApiProperty({ description: 'Live-grant sum (allotment + rollover + non-expiring top-ups, expired excluded), BIGINT-safe stringified.', example: '1000' })
  @IsNumberString({ no_symbols: true })
  grantedCredits!: string;

  @ApiProperty({ description: 'Spent this billing period (whole credits, floored in the client’s favor), BIGINT-safe stringified.', example: '250' })
  @IsNumberString({ no_symbols: true })
  spentCredits!: string;

  // Unlike the other bigint-string fields here, this one is signed: postpaid
  // spend running into the overage cap makes it genuinely negative (e.g.
  // allotment 100 / spend 110 -> "-10" with canProceed still true). Plain
  // IsNumberString({ no_symbols: true }) compiles to /^[0-9]+$/ and would
  // reject that leading '-', so this field alone uses an explicit signed
  // pattern.
  @ApiProperty({ description: 'grantedCredits − spentCredits; may be negative once postpaid overage is in use, BIGINT-safe stringified.', example: '750' })
  @Matches(/^-?\d+$/)
  remainingCredits!: string;

  @ApiProperty({ description: 'Postpaid overage cap (whole credits), BIGINT-safe stringified; null for prepaid or when unset.', type: String, nullable: true, example: '200' })
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  overageCapCredits!: string | null;

  @ApiProperty({ description: 'grantedCredits + overage cap (prepaid: equals grantedCredits), BIGINT-safe stringified.', example: '1200' })
  @IsNumberString({ no_symbols: true })
  effectiveLimitCredits!: string;
}
