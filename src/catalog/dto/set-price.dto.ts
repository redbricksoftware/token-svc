import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsDefined, IsNumberString, IsOptional } from 'class-validator';

/**
 * Price fields are validated as numeric strings via @IsNumberString and
 * converted to bigint at the service/controller boundary (matching the pattern
 * used by shared-dto's PostUsageDTO and upsert-budget-config.dto.ts — BOC-19
 * converged all three onto this canonical form).
 */
export class SetPriceDto {
  @ApiProperty({ type: 'string', description: 'Non-negative integer string (micro-cents per token)' })
  @IsDefined()
  @IsNumberString({ no_symbols: true })
  inputMicroCentsPerToken!: string;

  @ApiProperty({ type: 'string', description: 'Non-negative integer string (micro-cents per token)' })
  @IsDefined()
  @IsNumberString({ no_symbols: true })
  outputMicroCentsPerToken!: string;

  @ApiProperty({ type: 'string', description: 'Non-negative integer string (micro-cents per token)' })
  @IsDefined()
  @IsNumberString({ no_symbols: true })
  cacheWriteMicroCentsPerToken!: string;

  @ApiProperty({ type: 'string', description: 'Non-negative integer string (micro-cents per token)' })
  @IsDefined()
  @IsNumberString({ no_symbols: true })
  cacheReadMicroCentsPerToken!: string;

  @ApiPropertyOptional({ type: 'string', description: 'Non-negative integer string (micro-cents per audio-second; STT). Defaults to 0.' })
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  audioSecondMicroCents?: string;

  @ApiPropertyOptional({ type: 'string', description: 'Non-negative integer string (micro-cents per character; TTS). Defaults to 0.' })
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  charMicroCents?: string;
}
