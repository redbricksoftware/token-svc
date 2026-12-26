import type {
  CreditPolicyDTO as SdkCreditPolicyDTO,
  UpdateCreditPolicyDTO as SdkUpdateCreditPolicyDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsEnum, IsInt, IsNumberString, IsOptional, Max, Min, ValidateIf } from 'class-validator';
import { BillingModeENUM, CreditBillingPeriodENUM, CreditOutagePolicyENUM } from '@redbricksoftware/token-svc-sdk/types';

/**
 * GET response for an org's effective credit policy (`CreditPolicyService.getForOrg` —
 * returns the built-in default shape when no `org_credit_policy` row exists yet).
 */
export class CreditPolicyDTO implements SdkCreditPolicyDTO {
  @ApiProperty() orgId!: string;
  @ApiProperty({ enum: BillingModeENUM, enumName: 'BillingModeENUM' }) billingMode!: BillingModeENUM;
  @ApiProperty({ enum: CreditBillingPeriodENUM, enumName: 'CreditBillingPeriodENUM' }) billingPeriod!: CreditBillingPeriodENUM;
  @ApiProperty({ type: String }) allotmentCredits!: string;
  @ApiProperty({ type: String, nullable: true }) overageCapCredits!: string | null;
  @ApiProperty({ type: Number }) rolloverPercent!: number;
  @ApiProperty({ type: [Number] }) thresholdPercents!: number[];
  @ApiProperty({ type: String, nullable: true }) negotiatedOverageRateMicroCents!: string | null;

  // velocity caps. Optional rather than required-nullable so a
  // consumer pinned to an older shared-dto keeps typechecking while the
  // release rolls out. null = no cap for that window.
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Max credits spendable within one UTC calendar day; null = uncapped.' }) dailyCutoffCredits?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Max credits spendable within one ISO week (Mon 00:00 UTC); null = uncapped.' }) weeklyCutoffCredits?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Advisory daily notification threshold in credits; never blocks.' }) dailyWarningCredits?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Advisory weekly notification threshold in credits; never blocks.' }) weeklyWarningCredits?: string | null;
  @ApiPropertyOptional({ type: String, enum: ['NONE', 'METERED', 'UNMETERED'], description: 'Whether credits currently limit this org.' }) metering?: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Reason supplied on the most recent metering status change.' }) meteringReason?: string | null;
  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true, description: 'Timestamp of the most recent metering status change.' }) meteringChangedAt?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Actor / API key id recorded on the most recent metering status change.' }) meteringChangedBy?: string | null;
  @ApiPropertyOptional({ enum: CreditOutagePolicyENUM, description: 'Recommended SDK outage fallback policy.' }) outagePolicy?: CreditOutagePolicyENUM;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Degraded-mode micro-credit cap for FAIL_OPEN_CAPPED.' }) degradedCapCreditsMicro?: string | null;
}

/**
 * Optional, but unlike `@IsOptional()` an explicit null is validated (and so
 * rejected): these fields are NOT NULL in token-svc, where a null is a 500.
 */
const OmittableNotNull = () => ValidateIf((_object: object, value: unknown) => value !== undefined);

/**
 * PATCH body for `CreditPolicyService.upsert` — a partial merge onto the
 * existing (or default) policy row. Host proxy layers may enforce a field split
 * between admin-only billing terms and org-level notification/velocity fields.
 */
export class UpdateCreditPolicyDTO implements SdkUpdateCreditPolicyDTO {
  // PLATFORM_ADMIN-only fields (enforced by the svc proxy layer — Task 9):
  @ApiPropertyOptional({ enum: BillingModeENUM }) @OmittableNotNull() @IsEnum(BillingModeENUM) billingMode?: BillingModeENUM;
  @ApiPropertyOptional({ enum: CreditBillingPeriodENUM }) @OmittableNotNull() @IsEnum(CreditBillingPeriodENUM) billingPeriod?: CreditBillingPeriodENUM;
  @ApiPropertyOptional({ type: String }) @OmittableNotNull() @IsNumberString({ no_symbols: true }) allotmentCredits?: string;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) overageCapCredits?: string | null;
  @ApiPropertyOptional({ type: Number }) @OmittableNotNull() @IsInt() @Min(0) @Max(100) rolloverPercent?: number;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) negotiatedOverageRateMicroCents?: string | null;
  // ORG_BUDGET_MANAGE fields:
  @ApiPropertyOptional({ type: [Number] }) @OmittableNotNull() @IsArray() @IsInt({ each: true }) @Min(1, { each: true }) @Max(99, { each: true }) thresholdPercents?: number[];
  // velocity caps. Deliberately NOT billing terms: they are the
  // org-facing replacement for the retiring cents cutoffs, so the svc proxy's
  // PLATFORM_ONLY_CREDIT_POLICY_FIELDS split must keep them on the
  // ORG_BUDGET_MANAGE side, and token-svc's updatePolicy 422 guard must keep
  // them out of its BILLING_TERMS_FIELDS set. `no_symbols` rejects a leading
  // '-': a negative cap has no meaning. null clears the cap.
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) dailyCutoffCredits?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) weeklyCutoffCredits?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) dailyWarningCredits?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) weeklyWarningCredits?: string | null;
  @ApiPropertyOptional({ enum: CreditOutagePolicyENUM }) @OmittableNotNull() @IsEnum(CreditOutagePolicyENUM) outagePolicy?: CreditOutagePolicyENUM;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) degradedCapCreditsMicro?: string | null;
}
