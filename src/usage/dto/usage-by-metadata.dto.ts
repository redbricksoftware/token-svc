import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsISO8601, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';

/** The keys that can be grouped by. The key itself still only ever reaches SQL as a parameter. */
export const METADATA_KEY = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/;
export const USAGE_BY_METADATA_DEFAULT_LIMIT = 20;
export const USAGE_BY_METADATA_MAX_LIMIT = 100;

const KEY_MESSAGE = '$property must be 1 to 64 letters, digits, or _ . : - and begin with a letter, a digit or _';

export class UsageByMetadataQueryDto {
  @ApiProperty({ description: 'Top-level metadata key to group by', pattern: METADATA_KEY.source, example: 'projectId' })
  @Matches(METADATA_KEY, { message: KEY_MESSAGE })
  key!: string;

  @ApiProperty({ description: 'ISO-8601 lower bound (inclusive)' })
  @IsISO8601({ strict: true })
  from!: string;

  @ApiProperty({ description: 'ISO-8601 upper bound (exclusive)' })
  @IsISO8601({ strict: true })
  to!: string;

  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: USAGE_BY_METADATA_MAX_LIMIT, default: USAGE_BY_METADATA_DEFAULT_LIMIT, description: 'How many items to return; the totals cover all of them' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : value))
  @IsInt()
  @Min(1)
  @Max(USAGE_BY_METADATA_MAX_LIMIT)
  limit?: number;

  @ApiPropertyOptional({ description: 'A second metadata key, whose different values are counted in each item', pattern: METADATA_KEY.source, example: 'sessionId' })
  @IsOptional()
  @Matches(METADATA_KEY, { message: KEY_MESSAGE })
  distinctKey?: string;

  @ApiPropertyOptional({ description: 'Only events whose metadata has filterValue under this key. Needs filterValue', pattern: METADATA_KEY.source })
  @ValidateIf((q: UsageByMetadataQueryDto) => q.filterKey !== undefined || q.filterValue !== undefined)
  @Matches(METADATA_KEY, { message: KEY_MESSAGE })
  filterKey?: string;

  @ApiPropertyOptional({ description: 'Needs filterKey', maxLength: 4096 })
  @ValidateIf((q: UsageByMetadataQueryDto) => q.filterKey !== undefined || q.filterValue !== undefined)
  @IsString()
  @MaxLength(4096)
  // Postgres text cannot hold it, and so no event has it.
  @Matches(/^[^\0]*$/, { message: 'filterValue must not contain a null character' })
  filterValue?: string;

  @ApiPropertyOptional({ enum: ['MODEL'], description: 'One item for each value and model' })
  @IsOptional()
  @IsIn(['MODEL'])
  splitBy?: 'MODEL';
}

export class UsageSumsDto {
  @ApiProperty({ example: '120', description: 'Sum of the known costs, in cents' })
  totalCostCents!: string;

  @ApiProperty({ example: '0' })
  totalCreditsMicro!: string;

  @ApiProperty({ example: '7' })
  eventCount!: string;

  @ApiProperty({ example: '1', description: 'Events whose cost is unknown; totalCostCents does not include them' })
  unknownCostEventCount!: string;
}

export class UsageByMetadataItemDto extends UsageSumsDto {
  @ApiProperty({ description: 'The value under the key; numbers and booleans as text' })
  value!: string;

  @ApiProperty({ type: String, nullable: true, description: 'Null without splitBy=MODEL' })
  vendor!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Null without splitBy=MODEL' })
  model!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Different values under distinctKey; null without distinctKey' })
  distinctCount!: string | null;
}

export class UsageByMetadataTotalsDto extends UsageSumsDto {
  @ApiProperty({ example: '42', description: 'How many items there are without the limit' })
  groupCount!: string;
}

export class UsageByMetadataResponseDto {
  @ApiProperty() key!: string;
  @ApiProperty() from!: string;
  @ApiProperty() to!: string;
  @ApiProperty({ type: 'integer' }) limit!: number;

  @ApiProperty({ type: [UsageByMetadataItemDto], description: 'Most credits first, then highest cost' })
  items!: UsageByMetadataItemDto[];

  @ApiProperty({ type: UsageByMetadataTotalsDto, description: 'All events that have the key, also those beyond the limit' })
  totals!: UsageByMetadataTotalsDto;

  @ApiProperty({ type: UsageSumsDto, description: 'Events without the key, or with null, an object or an array under it' })
  withoutKey!: UsageSumsDto;
}
