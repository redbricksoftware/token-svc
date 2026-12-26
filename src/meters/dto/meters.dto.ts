import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ChargeCadenceENUM,
  ChargeKindENUM,
  MeterAggregationENUM,
  MeterCapWindowENUM,
  MeterEventSourceENUM,
  PricingModelENUM,
  type CreateMeterDTO,
  type CreateMeterRateCardDTO,
  type CreateOrgFeeScheduleDTO,
  type CreateOrgMeterCapDTO,
  type MeterCapCheckRequestDTO,
  type MeterDTO,
  type MeterEventRowDTO,
  type MeterRateCardDTO,
  type OrgFeeScheduleDTO,
  type OrgMeterCapDTO,
  type PostAdminMeterEventDTO,
  type PostMeterEventDTO,
  type PricingTierDTO,
  type SimulateMeterRateRequestDTO,
  type UpdateMeterDTO,
  type UpdateOrgFeeScheduleDTO,
  type UpdateOrgMeterCapDTO,
  type VoidMeterEventDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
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
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type { Meter } from '../entities/meter.entity.js';
import type { MeterEvent } from '../entities/meter-event.entity.js';
import type { MeterRateCard } from '../entities/meter-rate-card.entity.js';
import type { OrgFeeSchedule } from '../entities/org-fee-schedule.entity.js';
import type { OrgMeterCap } from '../entities/org-meter-cap.entity.js';
import { formatMicroToDecimal } from '../services/meter-rating.service.js';

export class CreateMeterDto implements CreateMeterDTO {
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(64) slug!: string;
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(128) displayName!: string;
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(64) unit!: string;
  @ApiProperty({ enum: MeterAggregationENUM }) @IsEnum(MeterAggregationENUM) aggregation!: MeterAggregationENUM;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(64) featureKey?: string | null;
}

export class UpdateMeterDto implements UpdateMeterDTO {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(128) displayName?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) unit?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(2000) description?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(64) featureKey?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

export class PricingTierDto implements PricingTierDTO {
  @ApiProperty({ nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) upToUnitsMicro!: string | null;
  @ApiProperty() @IsNumberString({ no_symbols: true }) unitPriceMicroCents!: string;
  @ApiPropertyOptional() @IsOptional() @IsNumberString({ no_symbols: true }) flatFeeCents?: string;
}

export class CreateMeterRateCardDto implements CreateMeterRateCardDTO {
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsUUID() orgId?: string | null;
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(32) version!: string;
  @ApiProperty({ enum: PricingModelENUM }) @IsEnum(PricingModelENUM) pricingModel!: PricingModelENUM;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(8) currency?: string;
  @ApiPropertyOptional() @IsOptional() @IsNumberString({ no_symbols: true }) unitPriceMicroCents?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) packageSizeMicro?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsString() includedQuantity?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) minimumChargeCents?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsNumberString({ no_symbols: true }) maximumChargeCents?: string | null;
  @ApiPropertyOptional({ type: [PricingTierDto], nullable: true })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PricingTierDto)
  tiers?: PricingTierDto[] | null;
  @ApiPropertyOptional() @IsOptional() @IsDateString() effectiveFrom?: string;
}

export class SimulateMeterRateRequestDto implements SimulateMeterRateRequestDTO {
  @ApiProperty() @IsNotEmpty() @IsString() quantity!: string;
}

export class PostMeterEventDto implements PostMeterEventDTO {
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(64) meterSlug!: string;
  @ApiProperty() @IsDateString() occurredAt!: string;
  @ApiProperty() @IsNotEmpty() @IsString() quantity!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) subjectId?: string;
  @ApiPropertyOptional({ enum: MeterEventSourceENUM }) @IsOptional() @IsEnum(MeterEventSourceENUM) source?: MeterEventSourceENUM;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) actorId?: string;
  @ApiPropertyOptional() @IsOptional() @IsObject() dimensions?: Record<string, unknown>;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) idempotencyKey?: string;
}

export class PostAdminMeterEventDto extends PostMeterEventDto implements PostAdminMeterEventDTO {
  @ApiProperty() @IsUUID() orgId!: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() billable?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(32) waivedReason?: string;
}

export class PostMeterEventBatchDto {
  @ApiProperty({ type: [PostMeterEventDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PostMeterEventDto)
  events!: PostMeterEventDto[];
}

export class PostAdminMeterEventBatchDto {
  @ApiProperty({ type: [PostAdminMeterEventDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PostAdminMeterEventDto)
  events!: PostAdminMeterEventDto[];
}

export class CreateOrgFeeScheduleDto implements CreateOrgFeeScheduleDTO {
  @ApiProperty({ enum: ChargeKindENUM }) @IsEnum(ChargeKindENUM) kind!: ChargeKindENUM;
  @ApiProperty({ enum: ChargeCadenceENUM }) @IsEnum(ChargeCadenceENUM) cadence!: ChargeCadenceENUM;
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(64) sku!: string;
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(200) name!: string;
  @ApiProperty() @IsNumberString({ no_symbols: true }) amountCents!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(8) currency?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(64) featureKey?: string | null;
  @ApiProperty() @IsDateString() effectiveFrom!: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsDateString() effectiveTo?: string | null;
}

export class UpdateOrgFeeScheduleDto implements UpdateOrgFeeScheduleDTO {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsNumberString({ no_symbols: true }) amountCents?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(64) featureKey?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsDateString() effectiveTo?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

export class CreateOrgMeterCapDto implements CreateOrgMeterCapDTO {
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(64) meterSlug!: string;
  @ApiProperty({ enum: MeterCapWindowENUM }) @IsEnum(MeterCapWindowENUM) window!: MeterCapWindowENUM;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(128) dimensionKey?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(200) dimensionValue?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() softCap?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() hardCap?: string | null;
  @ApiPropertyOptional({ type: [Number] }) @IsOptional() @IsArray() @ArrayMaxSize(10) @IsInt({ each: true }) @Min(1, { each: true }) @Max(100, { each: true }) thresholdPercents?: number[];
  @ApiPropertyOptional() @IsOptional() @IsBoolean() enforceHardCap?: boolean;
}

export class UpdateOrgMeterCapDto implements UpdateOrgMeterCapDTO {
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() softCap?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() hardCap?: string | null;
  @ApiPropertyOptional({ type: [Number] }) @IsOptional() @IsArray() @ArrayMaxSize(10) @IsInt({ each: true }) @Min(1, { each: true }) @Max(100, { each: true }) thresholdPercents?: number[];
  @ApiPropertyOptional() @IsOptional() @IsBoolean() enforceHardCap?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

export class MeterCapCheckRequestDto implements MeterCapCheckRequestDTO {
  @ApiPropertyOptional() @IsOptional() @IsString() additionalQuantity?: string;
  @ApiPropertyOptional() @IsOptional() @IsObject() dimensions?: Record<string, unknown>;
}

export class VoidMeterEventDto implements VoidMeterEventDTO {
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(200) reason!: string;
}

export function toMeterDTO(m: Meter): MeterDTO {
  return {
    id: m.id,
    slug: m.slug,
    displayName: m.displayName,
    unit: m.unit,
    aggregation: m.aggregation,
    description: m.description,
    featureKey: m.featureKey ?? null,
    isActive: m.isActive,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString(),
  };
}

export function toMeterRateCardDTO(c: MeterRateCard): MeterRateCardDTO {
  return {
    id: c.id,
    meterId: c.meterId,
    orgId: c.orgId,
    version: c.version,
    status: c.status,
    pricingModel: c.pricingModel,
    currency: c.currency,
    unitPriceMicroCents: c.unitPriceMicroCents.toString(),
    packageSizeMicro: c.packageSizeMicro === null ? null : c.packageSizeMicro.toString(),
    includedQuantityMicro: (c.includedQuantityMicro ?? 0n).toString(),
    includedQuantityDecimal: formatMicroToDecimal(c.includedQuantityMicro ?? 0n),
    minimumChargeCents: c.minimumChargeCents == null ? null : c.minimumChargeCents.toString(),
    maximumChargeCents: c.maximumChargeCents == null ? null : c.maximumChargeCents.toString(),
    tiers: c.tiers,
    effectiveFrom: c.effectiveFrom.toISOString(),
    publishedAt: c.publishedAt ? c.publishedAt.toISOString() : null,
    createdAt: c.createdAt.toISOString(),
  };
}

export function toMeterEventRowDTO(e: MeterEvent): MeterEventRowDTO {
  return {
    id: e.id,
    orgId: e.orgId,
    meterId: e.meterId,
    meterSlug: e.meter?.slug ?? '',
    occurredAt: e.occurredAt.toISOString(),
    quantityMicro: e.quantityMicro.toString(),
    quantityDecimal: formatMicroToDecimal(e.quantityMicro),
    subjectId: e.subjectId,
    source: e.source,
    description: e.description,
    actorId: e.actorId,
    dimensions: e.dimensions,
    ratedCostMicroCents: e.ratedCostMicroCents === null ? null : e.ratedCostMicroCents.toString(),
    ratedCreditsMicro: e.ratedCreditsMicro === null ? null : e.ratedCreditsMicro.toString(),
    billable: e.billable,
    waivedReason: e.waivedReason,
    idempotencyKey: e.idempotencyKey,
    createdAt: e.createdAt.toISOString(),
  };
}

export function toOrgFeeScheduleDTO(f: OrgFeeSchedule): OrgFeeScheduleDTO {
  return {
    id: f.id,
    orgId: f.orgId,
    kind: f.kind,
    cadence: f.cadence,
    sku: f.sku,
    name: f.name,
    amountCents: f.amountCents.toString(),
    currency: f.currency,
    featureKey: f.featureKey ?? null,
    effectiveFrom: f.effectiveFrom.toISOString(),
    effectiveTo: f.effectiveTo ? f.effectiveTo.toISOString() : null,
    isActive: f.isActive,
    createdAt: f.createdAt.toISOString(),
    updatedAt: f.updatedAt.toISOString(),
  };
}

export function toOrgMeterCapDTO(c: OrgMeterCap): OrgMeterCapDTO {
  return {
    id: c.id,
    orgId: c.orgId,
    meterSlug: c.meterSlug,
    window: c.window,
    dimensionKey: c.dimensionKey,
    dimensionValue: c.dimensionValue,
    softCapMicro: c.softCapMicro === null ? null : c.softCapMicro.toString(),
    hardCapMicro: c.hardCapMicro === null ? null : c.hardCapMicro.toString(),
    thresholdPercents: c.thresholdPercents ?? [],
    enforceHardCap: c.enforceHardCap ?? false,
    isActive: c.isActive,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}
