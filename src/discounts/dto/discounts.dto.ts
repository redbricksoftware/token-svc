import type {
  AppliedDiscountLineDTO,
  AssignOrgDiscountInputDTO,
  CreateDiscountTemplateDTO,
  CreateOrgDiscountDTO,
  DiscountScopeTargetsDTO,
  DiscountTemplateDTO,
  OrgDiscountApplicationDTO,
  OrgDiscountDTO,
  PreviewOrgDiscountsRequestDTO,
  RevokeOrgDiscountDTO,
  UpdateDiscountTemplateDTO,
  UpdateOrgDiscountDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import {
  DiscountCompoundModeENUM,
  DiscountCreditImpactENUM,
  DiscountDurationTypeENUM,
  DiscountScopeTypeENUM,
  DiscountStackingModeENUM,
  DiscountTypeENUM,
  OrgDiscountStatusENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type { DiscountTemplate } from '../entities/discount-template.entity.js';
import type { OrgDiscountApplication } from '../entities/org-discount-application.entity.js';
import type { OrgDiscount } from '../entities/org-discount.entity.js';

export function toDiscountTemplateDTO(t: DiscountTemplate): DiscountTemplateDTO {
  return {
    id: t.id,
    code: t.code,
    name: t.name,
    description: t.description,
    discountType: t.discountType,
    percentBps: t.percentBps,
    amountCents: t.amountCents === null ? null : t.amountCents.toString(),
    bonusQuantityMicro: t.bonusQuantityMicro === null ? null : t.bonusQuantityMicro.toString(),
    overrideUnitPriceMicroCents: t.overrideUnitPriceMicroCents === null ? null : t.overrideUnitPriceMicroCents.toString(),
    currency: t.currency,
    scopeType: t.scopeType,
    scopeTargets: t.scopeTargets ?? {},
    maxDiscountCentsPerPeriod: t.maxDiscountCentsPerPeriod === null ? null : t.maxDiscountCentsPerPeriod.toString(),
    maxTotalDiscountCents: t.maxTotalDiscountCents === null ? null : t.maxTotalDiscountCents.toString(),
    minSubtotalCents: t.minSubtotalCents === null ? null : t.minSubtotalCents.toString(),
    stackingMode: t.stackingMode,
    compoundMode: t.compoundMode,
    applyOrder: t.applyOrder,
    appliesToCustomRates: Boolean(t.appliesToCustomRates),
    creditImpact: t.creditImpact,
    durationType: t.durationType,
    durationPeriods: t.durationPeriods,
    eligiblePlanSlugs: t.eligiblePlanSlugs ?? null,
    isActive: t.isActive,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

export function toOrgDiscountDTO(d: OrgDiscount, lifetimeAppliedCents?: bigint): OrgDiscountDTO {
  return {
    id: d.id,
    orgId: d.orgId,
    templateId: d.templateId,
    planAssignmentId: d.planAssignmentId,
    keepOnPlanChange: Boolean(d.keepOnPlanChange),
    code: d.code,
    name: d.name,
    description: d.description,
    discountType: d.discountType,
    percentBps: d.percentBps,
    amountCents: d.amountCents === null ? null : d.amountCents.toString(),
    bonusQuantityMicro: d.bonusQuantityMicro === null ? null : d.bonusQuantityMicro.toString(),
    overrideUnitPriceMicroCents: d.overrideUnitPriceMicroCents === null ? null : d.overrideUnitPriceMicroCents.toString(),
    currency: d.currency,
    scopeType: d.scopeType,
    scopeTargets: d.scopeTargets ?? {},
    maxDiscountCentsPerPeriod: d.maxDiscountCentsPerPeriod === null ? null : d.maxDiscountCentsPerPeriod.toString(),
    maxTotalDiscountCents: d.maxTotalDiscountCents === null ? null : d.maxTotalDiscountCents.toString(),
    minSubtotalCents: d.minSubtotalCents === null ? null : d.minSubtotalCents.toString(),
    stackingMode: d.stackingMode,
    compoundMode: d.compoundMode,
    applyOrder: d.applyOrder,
    appliesToCustomRates: Boolean(d.appliesToCustomRates),
    creditImpact: d.creditImpact,
    durationType: d.durationType,
    durationPeriods: d.durationPeriods,
    effectiveFrom: d.effectiveFrom.toISOString(),
    effectiveTo: d.effectiveTo ? d.effectiveTo.toISOString() : null,
    status: d.status,
    reason: d.reason,
    externalRef: d.externalRef,
    createdBy: d.createdBy,
    revokedAt: d.revokedAt ? d.revokedAt.toISOString() : null,
    revokedBy: d.revokedBy,
    revokedReason: d.revokedReason,
    ...(lifetimeAppliedCents !== undefined ? { lifetimeAppliedCents: lifetimeAppliedCents.toString() } : {}),
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

export function toOrgDiscountApplicationDTO(a: OrgDiscountApplication): OrgDiscountApplicationDTO {
  return {
    id: a.id,
    orgId: a.orgId,
    orgDiscountId: a.orgDiscountId,
    periodStart: a.periodStart.toISOString(),
    periodEnd: a.periodEnd.toISOString(),
    targetSku: a.targetSku,
    grossCents: a.grossCents.toString(),
    discountCents: a.discountCents.toString(),
    netCents: a.netCents.toString(),
    submissionId: a.submissionId,
    createdAt: a.createdAt.toISOString(),
  };
}

export type AppliedDiscountLineMap = Map<string, AppliedDiscountLineDTO[]>;

const NON_NEG_INT_RE = /^\d+$/;

export class CreateDiscountTemplateDto implements CreateDiscountTemplateDTO {
  @IsString()
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_:-]{1,63}$/)
  code!: string;

  @IsString()
  @MaxLength(160)
  name!: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsEnum(DiscountTypeENUM)
  discountType!: DiscountTypeENUM;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  percentBps?: number | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  amountCents?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  bonusQuantityMicro?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  overrideUnitPriceMicroCents?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  currency?: string;

  @IsEnum(DiscountScopeTypeENUM)
  scopeType!: DiscountScopeTypeENUM;

  @IsOptional()
  @IsObject()
  scopeTargets?: DiscountScopeTargetsDTO;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  maxDiscountCentsPerPeriod?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  maxTotalDiscountCents?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  minSubtotalCents?: string | null;

  @IsOptional()
  @IsEnum(DiscountStackingModeENUM)
  stackingMode?: DiscountStackingModeENUM;

  @IsOptional()
  @IsEnum(DiscountCompoundModeENUM)
  compoundMode?: DiscountCompoundModeENUM;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  applyOrder?: number;

  @IsOptional()
  @IsBoolean()
  appliesToCustomRates?: boolean;

  @IsOptional()
  @IsEnum(DiscountCreditImpactENUM)
  creditImpact?: DiscountCreditImpactENUM;

  @IsOptional()
  @IsEnum(DiscountDurationTypeENUM)
  durationType?: DiscountDurationTypeENUM;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1200)
  durationPeriods?: number | null;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  eligiblePlanSlugs?: string[] | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateDiscountTemplateDto implements UpdateDiscountTemplateDTO {
  @IsOptional()
  @IsString()
  @MaxLength(160)
  name?: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  percentBps?: number | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  amountCents?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  bonusQuantityMicro?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  overrideUnitPriceMicroCents?: string | null;

  @IsOptional()
  @IsObject()
  scopeTargets?: DiscountScopeTargetsDTO;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  maxDiscountCentsPerPeriod?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  maxTotalDiscountCents?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  minSubtotalCents?: string | null;

  @IsOptional()
  @IsEnum(DiscountStackingModeENUM)
  stackingMode?: DiscountStackingModeENUM;

  @IsOptional()
  @IsEnum(DiscountCompoundModeENUM)
  compoundMode?: DiscountCompoundModeENUM;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  applyOrder?: number;

  @IsOptional()
  @IsBoolean()
  appliesToCustomRates?: boolean;

  @IsOptional()
  @IsEnum(DiscountCreditImpactENUM)
  creditImpact?: DiscountCreditImpactENUM;

  @IsOptional()
  @IsEnum(DiscountDurationTypeENUM)
  durationType?: DiscountDurationTypeENUM;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1200)
  durationPeriods?: number | null;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  eligiblePlanSlugs?: string[] | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class AssignOrgDiscountInputDto implements AssignOrgDiscountInputDTO {
  @IsOptional()
  @IsString()
  templateId?: string;

  @IsOptional()
  @IsString()
  templateCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  code?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  name?: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsEnum(DiscountTypeENUM)
  discountType?: DiscountTypeENUM;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  percentBps?: number | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  amountCents?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  bonusQuantityMicro?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  overrideUnitPriceMicroCents?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  currency?: string;

  @IsOptional()
  @IsEnum(DiscountScopeTypeENUM)
  scopeType?: DiscountScopeTypeENUM;

  @IsOptional()
  @IsObject()
  scopeTargets?: DiscountScopeTargetsDTO;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  maxDiscountCentsPerPeriod?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  maxTotalDiscountCents?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  minSubtotalCents?: string | null;

  @IsOptional()
  @IsEnum(DiscountStackingModeENUM)
  stackingMode?: DiscountStackingModeENUM;

  @IsOptional()
  @IsEnum(DiscountCompoundModeENUM)
  compoundMode?: DiscountCompoundModeENUM;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  applyOrder?: number;

  @IsOptional()
  @IsBoolean()
  appliesToCustomRates?: boolean;

  @IsOptional()
  @IsEnum(DiscountCreditImpactENUM)
  creditImpact?: DiscountCreditImpactENUM;

  @IsOptional()
  @IsEnum(DiscountDurationTypeENUM)
  durationType?: DiscountDurationTypeENUM;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1200)
  durationPeriods?: number | null;

  @IsOptional()
  @IsISO8601()
  effectiveFrom?: string;

  @IsOptional()
  @IsISO8601()
  effectiveTo?: string | null;

  @IsOptional()
  @IsBoolean()
  keepOnPlanChange?: boolean;

  @IsOptional()
  @IsString()
  reason?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  externalRef?: string | null;
}

export class CreateOrgDiscountDto extends AssignOrgDiscountInputDto implements CreateOrgDiscountDTO {
  @IsOptional()
  @IsString()
  planAssignmentId?: string | null;
}

export class UpdateOrgDiscountDto implements UpdateOrgDiscountDTO {
  @IsOptional()
  @IsString()
  @MaxLength(160)
  name?: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsIn([OrgDiscountStatusENUM.ACTIVE, OrgDiscountStatusENUM.PAUSED])
  status?: OrgDiscountStatusENUM.ACTIVE | OrgDiscountStatusENUM.PAUSED;

  @IsOptional()
  @IsISO8601()
  effectiveTo?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1200)
  durationPeriods?: number | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  maxDiscountCentsPerPeriod?: string | null;

  @IsOptional()
  @IsString()
  @Matches(NON_NEG_INT_RE)
  maxTotalDiscountCents?: string | null;

  @IsOptional()
  @IsBoolean()
  keepOnPlanChange?: boolean;

  @IsOptional()
  @IsString()
  reason?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  externalRef?: string | null;
}

export class RevokeOrgDiscountDto implements RevokeOrgDiscountDTO {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class PreviewOrgDiscountsRequestDto implements PreviewOrgDiscountsRequestDTO {
  @IsISO8601()
  from!: string;

  @IsISO8601()
  to!: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AssignOrgDiscountInputDto)
  candidateDiscounts?: AssignOrgDiscountInputDto[];
}
