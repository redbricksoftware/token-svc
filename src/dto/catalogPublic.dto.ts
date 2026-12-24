import type {
  PublicLlmDTO as SdkPublicLlmDTO,
  PublicModelPriceDTO as SdkPublicModelPriceDTO,
  PublicModelDTO as SdkPublicModelDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class PublicLlmDTO implements SdkPublicLlmDTO {
  @ApiProperty({ description: 'LLM id (UUID).', type: String })
  id!: string;

  @ApiProperty({ description: 'Vendor slug.', example: 'anthropic', type: String })
  slug!: string;

  @ApiProperty({ description: 'Display name.', example: 'Anthropic', type: String })
  displayName!: string;
}

export class PublicModelPriceDTO implements SdkPublicModelPriceDTO {
  @ApiProperty({ description: 'Price row id (UUID).', type: String })
  id!: string;

  @ApiProperty({ description: 'Model id (UUID).', type: String })
  modelId!: string;

  @ApiProperty({ description: 'Integer micro-cents per token.', example: '300', type: String })
  inputMicroCentsPerToken!: string;

  @ApiProperty({ description: 'Integer micro-cents per token.', example: '1500', type: String })
  outputMicroCentsPerToken!: string;

  @ApiProperty({ description: 'Integer micro-cents per token.', example: '0', type: String })
  cacheWriteMicroCentsPerToken!: string;

  @ApiProperty({ description: 'Integer micro-cents per token.', example: '0', type: String })
  cacheReadMicroCentsPerToken!: string;

  @ApiPropertyOptional({ description: 'Integer micro-cents per second of audio (speech-to-text). 0 for token-priced models.', type: String, example: '0' })
  audioSecondMicroCents?: string;

  @ApiPropertyOptional({ description: 'Integer micro-cents per character (text-to-speech). 0 for token-priced models.', type: String, example: '0' })
  charMicroCents?: string;

  @ApiPropertyOptional({ description: 'ISO-4217 currency code (catalog is USD-only; wire omits it; consumers default to USD).', type: String })
  currency?: string;

  @ApiProperty({ description: 'Effective-from datetime.', type: String, format: 'date-time' })
  effectiveFrom!: string;

  @ApiProperty({ description: 'Effective-to datetime, null if current.', type: String, format: 'date-time', nullable: true })
  effectiveTo!: string | null;
}

export class PublicModelDTO implements SdkPublicModelDTO {
  @ApiProperty({ description: 'Model id (UUID).', type: String })
  id!: string;

  @ApiProperty({ description: 'Owning LLM id (UUID).', type: String })
  llmId!: string;

  @ApiProperty({ description: 'Model slug.', example: 'claude-sonnet-5-6', type: String })
  slug!: string;

  @ApiProperty({ description: 'Display name.', example: 'Claude Sonnet 5.6', type: String })
  displayName!: string;

  @ApiProperty({ description: 'Whether the model is currently active.', type: Boolean })
  isActive!: boolean;

  @ApiProperty({ description: 'Retirement datetime, null if active.', type: String, format: 'date-time', nullable: true })
  retiredAt!: string | null;

  @ApiProperty({ description: 'Currently active price, null if none.', type: () => PublicModelPriceDTO, nullable: true })
  currentPrice!: PublicModelPriceDTO | null;

  @ApiProperty({ description: 'Owning LLM (id/slug/displayName), null if not joined.', type: () => PublicLlmDTO, nullable: true })
  llm!: PublicLlmDTO | null;
}
