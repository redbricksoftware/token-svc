import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  BillingTargetCadenceENUM,
  BillingTargetTypeENUM,
  type BillingTargetConfigDTO,
  type CreateBillingTargetDTO,
  type PreviewBillingTargetDTO,
  type TriggerBillingSubmissionDTO,
  type UpdateBillingTargetDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { IsBoolean, IsDateString, IsEnum, IsNotEmpty, IsObject, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class CreateBillingTargetDto implements CreateBillingTargetDTO {
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsUUID() orgId?: string | null;
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(200) name!: string;
  @ApiProperty({ enum: BillingTargetTypeENUM }) @IsEnum(BillingTargetTypeENUM) type!: BillingTargetTypeENUM;
  @ApiPropertyOptional({ enum: BillingTargetCadenceENUM }) @IsOptional() @IsEnum(BillingTargetCadenceENUM) cadence?: BillingTargetCadenceENUM;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
  @ApiProperty({ type: Object }) @IsObject() config!: BillingTargetConfigDTO;
}

export class UpdateBillingTargetDto implements UpdateBillingTargetDTO {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) name?: string;
  @ApiPropertyOptional({ enum: BillingTargetCadenceENUM }) @IsOptional() @IsEnum(BillingTargetCadenceENUM) cadence?: BillingTargetCadenceENUM;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
  @ApiPropertyOptional({ type: Object }) @IsOptional() @IsObject() config?: BillingTargetConfigDTO;
}

export class PreviewBillingTargetDto implements PreviewBillingTargetDTO {
  @ApiProperty() @IsUUID() orgId!: string;
  @ApiProperty() @IsDateString() from!: string;
  @ApiProperty() @IsDateString() to!: string;
}

export class TriggerBillingSubmissionDto implements TriggerBillingSubmissionDTO {
  @ApiProperty() @IsUUID() orgId!: string;
  @ApiProperty() @IsDateString() from!: string;
  @ApiProperty() @IsDateString() to!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) idempotencyKey?: string;
}
