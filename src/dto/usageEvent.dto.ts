import type {
  PostUsageDTO as SdkPostUsageDTO,
  UsageBalancesDTO as SdkUsageBalancesDTO,
  UsageEventResponseDTO as SdkUsageEventResponseDTO,
  UsageEventRowDTO as SdkUsageEventRowDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsDateString,
  IsNotEmpty,
  IsNumberString,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

const tokenOpts = { description: 'Integer token count (BIGINT-safe string).', type: String, example: '1000' };

export class PostUsageDTO implements SdkPostUsageDTO {
  @ApiProperty({ description: 'Caller-supplied event label (e.g. agent name).', type: String, maxLength: 200, example: 'agent-run' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(200)
  name!: string;

  @ApiPropertyOptional({ description: 'Free-text description.', type: String, maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ApiProperty({ description: 'Client-supplied event time (ISO 8601).', type: String, format: 'date-time', example: '2026-05-09T00:00:00.000Z' })
  @IsDateString()
  occurredAt!: string;

  @ApiProperty({ description: 'LLM vendor slug.', type: String, example: 'anthropic' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(64)
  llm!: string;

  @ApiProperty({ description: 'Model slug (unique within the LLM).', type: String, example: 'claude-sonnet-5-6' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(64)
  model!: string;

  @ApiProperty(tokenOpts)
  @IsNumberString({ no_symbols: true })
  @MaxLength(18)
  inputTokens!: string;

  @ApiProperty(tokenOpts)
  @IsNumberString({ no_symbols: true })
  @MaxLength(18)
  outputTokens!: string;

  @ApiPropertyOptional(tokenOpts)
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  @MaxLength(18)
  cacheWriteTokens?: string;

  @ApiPropertyOptional(tokenOpts)
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  @MaxLength(18)
  cacheReadTokens?: string;

  @ApiPropertyOptional({
    description: 'Audio duration in seconds (decimal allowed) for per-second-billed STT models. Non-token billable unit.',
    type: String,
    example: '12.5',
  })
  @IsOptional()
  @IsNumberString({ no_symbols: false }) // decimals allowed (e.g. "12.5"); no leading sign
  @MaxLength(18)
  durationSec?: string;

  @ApiPropertyOptional({
    description: 'Character count for per-character-billed TTS models. Non-token billable unit.',
    type: String,
    example: '1840',
  })
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  @MaxLength(18)
  characterCount?: string;

  @ApiPropertyOptional({ description: 'Caller-supplied idempotency key.', type: String, maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  idempotencyKey?: string;

  @ApiPropertyOptional({ description: 'Free-form metadata; persisted verbatim.', type: 'object', additionalProperties: true })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}

export class UsageBalancesDTO implements SdkUsageBalancesDTO {
  @ApiPropertyOptional({ description: 'Cents accrued in the current UTC day.', type: String, nullable: true })
  day?: string | null;

  @ApiPropertyOptional({ description: 'Cents accrued in the current ISO week.', type: String, nullable: true })
  week?: string | null;

  @ApiPropertyOptional({ description: 'Cents accrued in the current calendar month.', type: String, nullable: true })
  month?: string | null;

  @ApiProperty({ description: 'Cents accrued in the current calendar year.', type: String })
  year!: string;
}

export class UsageEventResponseDTO implements SdkUsageEventResponseDTO {
  @ApiProperty({ description: 'Event id.', type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ description: 'Computed cost in integer cents; null when the model has no price.', type: String, nullable: true, example: '12345' })
  costCents!: string | null;

  @ApiProperty({ description: 'Computed cost as a display string in USD; null when the model has no price.', type: String, nullable: true, example: '123.45' })
  costUsd!: string | null;

  @ApiProperty({ description: 'Refreshed balances after this event.', type: () => UsageBalancesDTO })
  balances!: UsageBalancesDTO;
}

export class UsageEventRowDTO implements SdkUsageEventRowDTO {
  @ApiProperty({ description: 'Event id.', type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ description: 'Owning org id.', type: String, format: 'uuid' })
  orgId!: string;

  @ApiProperty({ description: 'Client-supplied event time.', type: String, format: 'date-time' })
  occurredAt!: string;

  @ApiProperty({ description: 'Event label.', type: String })
  name!: string;

  @ApiPropertyOptional({ description: 'Free-text description.', type: String, nullable: true })
  description!: string | null;

  @ApiProperty({ description: 'Resolved model id; null when the model is not in the catalog.', type: String, format: 'uuid', nullable: true })
  modelId!: string | null;

  @ApiProperty({ description: 'Frozen price-row id used to compute cost; null when the model has no price.', type: String, format: 'uuid', nullable: true })
  modelPriceId!: string | null;

  @ApiProperty({ description: 'LLM slug copied for display.', type: String, example: 'anthropic' })
  llm!: string;

  @ApiProperty({ description: 'Model slug copied for display.', type: String, example: 'claude-sonnet-5-6' })
  model!: string;

  @ApiProperty(tokenOpts) inputTokens!: string;
  @ApiProperty(tokenOpts) outputTokens!: string;
  @ApiProperty(tokenOpts) cacheWriteTokens!: string;
  @ApiProperty(tokenOpts) cacheReadTokens!: string;

  @ApiProperty({ description: 'Integer cents (BIGINT-safe string); null when the model has no price. Never 0 for that.', type: String, nullable: true })
  costCents!: string | null;

  @ApiProperty({ description: 'ISO-4217 currency code.', example: 'USD', type: String })
  currency!: string;

  @ApiPropertyOptional({ description: 'Idempotency key, if supplied.', type: String, nullable: true })
  idempotencyKey!: string | null;

  @ApiPropertyOptional({ description: 'Free-form metadata.', type: 'object', additionalProperties: true, nullable: true })
  metadata!: Record<string, unknown> | null;

  @ApiProperty({ description: 'Inserted-at ISO datetime.', type: String, format: 'date-time' })
  createdAt!: string;
}
