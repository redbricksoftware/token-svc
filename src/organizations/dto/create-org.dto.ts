import { ApiProperty } from '@nestjs/swagger';
import { OrgBillingModeENUM, OrgCreditPoolModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsEnum, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min } from 'class-validator';

export class CreateOrgDto {
  @ApiProperty({ required: false }) @IsOptional() @IsUUID() id?: string;
  @ApiProperty() @IsString() @MaxLength(200) name!: string;
  @ApiProperty({ type: [String], required: false }) @IsOptional() @IsArray() @ArrayMaxSize(20) @IsEmail({}, { each: true }) @MaxLength(254, { each: true }) emailRecipients?: string[];
  @ApiProperty({ required: false }) @IsOptional() @IsInt() @Min(1) @Max(28) billingExportDayOfMonth?: number;
  // ISO-4217: exactly 3 uppercase letters (e.g. "USD", "EUR") (BOC-13).
  @ApiProperty({ required: false, example: 'USD' }) @IsOptional() @IsString() @Length(3, 3) @Matches(/^[A-Z]{3}$/) currency?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() isActive?: boolean;

  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsUUID() parentOrgId?: string | null;
  @ApiProperty({ required: false, enum: OrgBillingModeENUM }) @IsOptional() @IsEnum(OrgBillingModeENUM) billingMode?: OrgBillingModeENUM;
  @ApiProperty({ required: false, enum: OrgCreditPoolModeENUM }) @IsOptional() @IsEnum(OrgCreditPoolModeENUM) creditPoolMode?: OrgCreditPoolModeENUM;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(128) erpEntityCode?: string | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(128) costCenterCode?: string | null;
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @MaxLength(128) externalBillingId?: string | null;
}
