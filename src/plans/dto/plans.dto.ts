import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  BillingModeENUM,
  ChargeCadenceENUM,
  ChargeKindENUM,
  CreditBillingPeriodENUM,
  MeterCapWindowENUM,
  type AssignOrgPlanDTO,
  type CreatePlanDTO,
  type EntitlementValue,
  type OrgPlanAssignmentDTO,
  type PlanCreditPolicyDefaultsDTO,
  type PlanDTO,
  type PlanFeeDefaultDTO,
  type PlanMeterCapDefaultDTO,
  type UpdatePlanDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumberString,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type { OrgPlanAssignment } from '../entities/org-plan-assignment.entity.js';
import type { Plan } from '../entities/plan.entity.js';
import { AssignOrgDiscountInputDto } from '../../discounts/dto/discounts.dto.js';

export class PlanCreditPolicyDefaultsDto implements PlanCreditPolicyDefaultsDTO {
  @ApiPropertyOptional({ enum: BillingModeENUM }) @IsOptional() @IsEnum(BillingModeENUM) billingMode?: BillingModeENUM;
  @ApiPropertyOptional({ enum: CreditBillingPeriodENUM }) @IsOptional() @IsEnum(CreditBillingPeriodENUM) billingPeriod?: CreditBillingPeriodENUM;
  @ApiPropertyOptional() @IsOptional() @IsNumberString({ no_symbols: true }) allotmentCredits?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) overageCapCredits?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(100) rolloverPercent?: number;
  @ApiPropertyOptional({ type: [Number] }) @IsOptional() @IsArray() @ArrayMaxSize(10) @IsInt({ each: true }) @Min(1, { each: true }) @Max(100, { each: true }) thresholdPercents?: number[];
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) negotiatedOverageRateMicroCents?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) dailyCutoffCredits?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) weeklyCutoffCredits?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) dailyWarningCredits?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) weeklyWarningCredits?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() metered?: boolean;
}

export class PlanFeeDefaultDto implements PlanFeeDefaultDTO {
  @ApiProperty({ enum: ChargeKindENUM }) @IsEnum(ChargeKindENUM) kind!: ChargeKindENUM;
  @ApiProperty({ enum: ChargeCadenceENUM }) @IsEnum(ChargeCadenceENUM) cadence!: ChargeCadenceENUM;
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(64) sku!: string;
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(200) name!: string;
  @ApiProperty() @IsNumberString({ no_symbols: true }) amountCents!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(8) currency?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(64) featureKey?: string | null;
}

export class PlanMeterCapDefaultDto implements PlanMeterCapDefaultDTO {
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(64) meterSlug!: string;
  @ApiProperty({ enum: MeterCapWindowENUM }) @IsEnum(MeterCapWindowENUM) window!: MeterCapWindowENUM;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(128) dimensionKey?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(200) dimensionValue?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() softCap?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() hardCap?: string | null;
  @ApiPropertyOptional({ type: [Number] }) @IsOptional() @IsArray() @ArrayMaxSize(10) @IsInt({ each: true }) @Min(1, { each: true }) @Max(100, { each: true }) thresholdPercents?: number[];
  @ApiPropertyOptional() @IsOptional() @IsBoolean() enforceHardCap?: boolean;
}

export class CreatePlanDto implements CreatePlanDTO {
  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  @MaxLength(64)
  @Matches(/^[a-z0-9][a-z0-9_-]{0,63}$/, {
    message: 'slug must start with a lowercase letter or digit and contain only lowercase letters, digits, _ or -',
  })
  slug!: string;

  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(160) name!: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(2000) description?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;

  @ApiPropertyOptional({ type: PlanCreditPolicyDefaultsDto, nullable: true })
  @IsOptional()
  @ValidateNested()
  @Type(() => PlanCreditPolicyDefaultsDto)
  creditPolicyDefaults?: PlanCreditPolicyDefaultsDto | null;

  @ApiPropertyOptional({ type: [PlanFeeDefaultDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => PlanFeeDefaultDto)
  feeDefaults?: PlanFeeDefaultDto[];

  @ApiPropertyOptional({ type: [PlanMeterCapDefaultDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => PlanMeterCapDefaultDto)
  meterCapDefaults?: PlanMeterCapDefaultDto[];

  @ApiPropertyOptional() @IsOptional() @IsObject() entitlements?: Record<string, EntitlementValue>;
}

export class UpdatePlanDto implements UpdatePlanDTO {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(160) name?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(2000) description?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;

  @ApiPropertyOptional({ type: PlanCreditPolicyDefaultsDto, nullable: true })
  @IsOptional()
  @ValidateNested()
  @Type(() => PlanCreditPolicyDefaultsDto)
  creditPolicyDefaults?: PlanCreditPolicyDefaultsDto | null;

  @ApiPropertyOptional({ type: [PlanFeeDefaultDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => PlanFeeDefaultDto)
  feeDefaults?: PlanFeeDefaultDto[];

  @ApiPropertyOptional({ type: [PlanMeterCapDefaultDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => PlanMeterCapDefaultDto)
  meterCapDefaults?: PlanMeterCapDefaultDto[];

  @ApiPropertyOptional() @IsOptional() @IsObject() entitlements?: Record<string, EntitlementValue>;
}

export class AssignOrgPlanDto implements AssignOrgPlanDTO {
  @ApiPropertyOptional() @IsOptional() @IsUUID() planId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) planSlug?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() effectiveFrom?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() applyDefaults?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsObject() entitlementOverrides?: Record<string, EntitlementValue>;
  @ApiPropertyOptional({ type: [AssignOrgDiscountInputDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => AssignOrgDiscountInputDto)
  discounts?: AssignOrgDiscountInputDto[];
  @ApiPropertyOptional() @IsOptional() @IsBoolean() preserveExistingDiscounts?: boolean;
}

export function toPlanDTO(p: Plan): PlanDTO {
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    description: p.description,
    isActive: p.isActive,
    creditPolicyDefaults: p.creditPolicyDefaults ?? null,
    feeDefaults: p.feeDefaults ?? [],
    meterCapDefaults: p.meterCapDefaults ?? [],
    entitlements: p.entitlements ?? {},
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export function toOrgPlanAssignmentDTO(a: OrgPlanAssignment): OrgPlanAssignmentDTO {
  if (!a.plan) {
    throw new Error(`OrgPlanAssignment ${a.id} missing loaded plan relation`);
  }
  return {
    id: a.id,
    orgId: a.orgId,
    planId: a.planId,
    plan: toPlanDTO(a.plan),
    effectiveFrom: a.effectiveFrom.toISOString(),
    effectiveTo: a.effectiveTo ? a.effectiveTo.toISOString() : null,
    entitlementOverrides: a.entitlementOverrides ?? {},
    isActive: a.isActive,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}
