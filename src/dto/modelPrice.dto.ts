import type {
  SetModelPriceDTO as SdkSetModelPriceDTO,
  ModelPriceRowDTO as SdkModelPriceRowDTO,
  ModelPriceHistoryDTO as SdkModelPriceHistoryDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNumberString, IsOptional } from 'class-validator';

const microOpts = { description: 'Integer micro-cents per token (BIGINT-safe string).', type: String, example: '1500' };

/**
 * Body of token-svc's set-price endpoint. svc forwards it unchanged and both
 * services reject unknown fields. There is no currency: the catalog is USD-only.
 */
export class SetModelPriceDTO implements SdkSetModelPriceDTO {
  @ApiProperty(microOpts)
  @IsNumberString({ no_symbols: true })
  inputMicroCentsPerToken!: string;

  @ApiProperty(microOpts)
  @IsNumberString({ no_symbols: true })
  outputMicroCentsPerToken!: string;

  @ApiProperty(microOpts)
  @IsNumberString({ no_symbols: true })
  cacheWriteMicroCentsPerToken!: string;

  @ApiProperty(microOpts)
  @IsNumberString({ no_symbols: true })
  cacheReadMicroCentsPerToken!: string;

  @ApiPropertyOptional({ description: 'Integer micro-cents per second of audio (speech-to-text). token-svc stores 0 when omitted, so send the current rate to keep it.', type: String, example: '0' })
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  audioSecondMicroCents?: string;

  @ApiPropertyOptional({ description: 'Integer micro-cents per character (text-to-speech). token-svc stores 0 when omitted, so send the current rate to keep it.', type: String, example: '0' })
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  charMicroCents?: string;
}

export class ModelPriceRowDTO implements SdkModelPriceRowDTO {
  @ApiProperty({ description: 'Price row id.', type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ description: 'Owning model id.', type: String, format: 'uuid' })
  modelId!: string;

  @ApiProperty(microOpts)
  inputMicroCentsPerToken!: string;

  @ApiProperty(microOpts)
  outputMicroCentsPerToken!: string;

  @ApiProperty(microOpts)
  cacheWriteMicroCentsPerToken!: string;

  @ApiProperty(microOpts)
  cacheReadMicroCentsPerToken!: string;

  @ApiPropertyOptional({ description: 'Integer micro-cents per second of audio (speech-to-text). 0 for token-priced models.', type: String, example: '0' })
  audioSecondMicroCents?: string;

  @ApiPropertyOptional({ description: 'Integer micro-cents per character (text-to-speech). 0 for token-priced models.', type: String, example: '0' })
  charMicroCents?: string;

  @ApiPropertyOptional({ description: 'ISO-4217 currency code (catalog is USD-only; wire omits it; consumers default to USD).', type: String })
  currency?: string;

  @ApiProperty({ description: 'Effective-from datetime.', type: String, format: 'date-time' })
  effectiveFrom!: string;

  @ApiPropertyOptional({ description: 'Effective-to datetime; null = current.', type: String, format: 'date-time', nullable: true })
  effectiveTo!: string | null;
}

export class ModelPriceHistoryDTO implements SdkModelPriceHistoryDTO {
  @ApiProperty({ type: [ModelPriceRowDTO], description: 'Price history rows, newest first.' })
  items!: ModelPriceRowDTO[];

  @ApiProperty({ type: String, nullable: true, description: 'Cursor for next page; null when no more results.' })
  nextCursor!: string | null;
}
