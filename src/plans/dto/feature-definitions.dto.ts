import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import {
  FeatureValueTypeENUM,
  type FeatureDefinition,
  type FeatureEntitlementValue,
} from '../entities/feature-definition.entity.js';

export interface FeatureDefinitionDTO {
  id: string;
  key: string;
  name: string;
  description: string | null;
  valueType: FeatureValueTypeENUM;
  options: string[];
  defaultValue: FeatureEntitlementValue | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export class CreateFeatureDefinitionDto {
  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  @MaxLength(64)
  @Matches(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, {
    message: 'key must start with a letter and contain only letters, digits, _ or -',
  })
  key!: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  @MaxLength(160)
  name!: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  @ApiProperty({ enum: FeatureValueTypeENUM })
  @IsEnum(FeatureValueTypeENUM)
  valueType!: FeatureValueTypeENUM;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  options?: string[];

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  defaultValue?: FeatureEntitlementValue | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateFeatureDefinitionDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(160)
  name?: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  @ApiPropertyOptional({ enum: FeatureValueTypeENUM })
  @IsOptional()
  @IsEnum(FeatureValueTypeENUM)
  valueType?: FeatureValueTypeENUM;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  options?: string[];

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  defaultValue?: FeatureEntitlementValue | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export function toFeatureDefinitionDTO(f: FeatureDefinition): FeatureDefinitionDTO {
  return {
    id: f.id,
    key: f.key,
    name: f.name,
    description: f.description,
    valueType: f.valueType,
    options: f.options ?? [],
    defaultValue: f.defaultValue ?? null,
    isActive: f.isActive,
    createdAt: f.createdAt.toISOString(),
    updatedAt: f.updatedAt.toISOString(),
  };
}
