import type {
  CreateOrgDTO as SdkCreateOrgDTO,
  UpdateOrgDTO as SdkUpdateOrgDTO,
  OrgRowDTO as SdkOrgRowDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class CreateOrgDTO implements SdkCreateOrgDTO {
  @ApiProperty({ description: 'Display name for the organization.', example: 'Acme', type: String, minLength: 1, maxLength: 200 })
  @IsString()
  @Length(1, 200)
  name!: string;

  @ApiPropertyOptional({ description: 'Recipients for cap alerts and billing-export emails.', type: [String], example: ['ops@acme.com'] })
  @IsArray()
  @IsOptional()
  @IsEmail({}, { each: true })
  emailRecipients?: string[];

  @ApiPropertyOptional({ description: 'ISO-4217 currency code; defaults to USD when omitted.', example: 'USD', type: String })
  @IsString()
  @IsOptional()
  @Length(3, 3)
  @Matches(/^[A-Z]{3}$/)
  currency?: string;
}

export class UpdateOrgDTO implements SdkUpdateOrgDTO {
  @ApiPropertyOptional({ description: 'New display name.', example: 'Acme Inc.', type: String, minLength: 1, maxLength: 200 })
  @IsString()
  @IsOptional()
  @Length(1, 200)
  name?: string;

  @ApiPropertyOptional({ description: 'Recipients for cap alerts and billing-export emails.', type: [String], example: ['ops@acme.com'] })
  @IsArray()
  @IsOptional()
  @IsEmail({}, { each: true })
  emailRecipients?: string[];

  @ApiPropertyOptional({ description: 'ISO-4217 currency code.', example: 'USD', type: String })
  @IsString()
  @IsOptional()
  @Length(3, 3)
  @Matches(/^[A-Z]{3}$/)
  currency?: string;

  @ApiPropertyOptional({ description: 'When false, all usage POSTs are rejected with 403.', example: true, type: Boolean })
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @ApiPropertyOptional({ description: 'Day of month for the monthly billing export (1-28).', example: 1, type: Number, minimum: 1, maximum: 28 })
  @IsInt()
  @IsOptional()
  @Min(1)
  @Max(28)
  billingExportDayOfMonth?: number;
}

export class OrgRowDTO implements SdkOrgRowDTO {
  @ApiProperty({ description: 'Organization id.', type: String, format: 'uuid', example: '11111111-2222-3333-4444-555555555555' })
  id!: string;

  @ApiProperty({ description: 'Display name.', example: 'Acme', type: String })
  name!: string;

  @ApiProperty({ description: 'Recipients for cap alerts and billing-export emails.', type: [String], example: ['ops@acme.com'] })
  emailRecipients!: string[];

  @ApiProperty({ description: 'ISO-4217 currency code.', example: 'USD', type: String })
  currency!: string;

  @ApiProperty({ description: 'When false, all usage POSTs are rejected.', example: true, type: Boolean })
  isActive!: boolean;

  @ApiProperty({ description: 'Day of month for the monthly billing export.', example: 1, type: Number })
  billingExportDayOfMonth!: number;

  @ApiProperty({ description: 'Created-at ISO datetime.', example: '2026-05-09T00:00:00.000Z', type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ description: 'Updated-at ISO datetime.', example: '2026-05-09T00:00:00.000Z', type: String, format: 'date-time' })
  updatedAt!: string;
}
