import type {
  CreateModelDTO as SdkCreateModelDTO,
  ModelRowDTO as SdkModelRowDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { PartialType, PickType, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, Length, Matches, Min } from 'class-validator';

/**
 * Body of token-svc's create-model endpoint. svc forwards it unchanged, and both
 * services reject unknown fields, so every name here must match token-svc's own DTO.
 */
export class CreateModelDTO implements SdkCreateModelDTO {
  @ApiProperty({ description: 'Slug of the owning LLM.', example: 'anthropic', type: String, minLength: 1, maxLength: 100 })
  @IsString()
  @Length(1, 100)
  llmSlug!: string;

  @ApiProperty({ description: 'Model slug (unique within an LLM).', example: 'claude-sonnet-5-6', type: String, minLength: 1, maxLength: 200 })
  @IsString()
  @Length(1, 200)
  @Matches(/^[a-z0-9._-]+$/)
  slug!: string;

  @ApiProperty({ description: 'Display name.', example: 'Claude Sonnet 5.6', type: String, minLength: 1, maxLength: 200 })
  @IsString()
  @Length(1, 200)
  displayName!: string;

  @ApiPropertyOptional({ description: 'Context window in tokens. token-svc stores 0 (unknown) when omitted.', type: Number, minimum: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  maxContextTokens?: number;

  @ApiPropertyOptional({ description: 'token-svc stores false when omitted.', type: Boolean })
  @IsOptional()
  @IsBoolean()
  supportsToolCalling?: boolean;

  @ApiPropertyOptional({ description: 'token-svc stores false when omitted.', type: Boolean })
  @IsOptional()
  @IsBoolean()
  supportsStructuredOutput?: boolean;

  @ApiPropertyOptional({ description: 'token-svc stores false when omitted.', type: Boolean })
  @IsOptional()
  @IsBoolean()
  supportsStreaming?: boolean;

  @ApiPropertyOptional({ description: 'token-svc stores false when omitted.', type: Boolean })
  @IsOptional()
  @IsBoolean()
  supportsVision?: boolean;
}

/**
 * Patch DTO for an existing model. Identity fields (llmSlug, slug) are omitted
 * because a model cannot be reassigned to a different LLM or renamed after creation.
 * Capabilities are omitted because token-svc updates them only as a full set.
 */
export class UpdateModelDTO extends PartialType(PickType(CreateModelDTO, ['displayName'] as const)) {}

export class ModelRowDTO implements SdkModelRowDTO {
  @ApiProperty({ description: 'Model id.', type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ description: 'Owning LLM id.', type: String, format: 'uuid' })
  llmId!: string;

  @ApiProperty({ description: 'Model slug.', example: 'claude-sonnet-5-6', type: String })
  slug!: string;

  @ApiProperty({ description: 'Display name.', example: 'Claude Sonnet 5.6', type: String })
  displayName!: string;

  @ApiProperty({ description: 'When false the model is hidden from new pickers.', example: true, type: Boolean })
  @IsBoolean()
  isActive!: boolean;

  @ApiPropertyOptional({ description: 'Retirement timestamp.', type: String, format: 'date-time', nullable: true })
  @IsOptional()
  retiredAt!: string | null;
}
