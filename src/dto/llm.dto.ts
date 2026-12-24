import type {
  CreateLlmDTO as SdkCreateLlmDTO,
  LlmRowDTO as SdkLlmRowDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { OmitType, PartialType, ApiProperty } from '@nestjs/swagger';
import { IsString, Length, Matches } from 'class-validator';

export class CreateLlmDTO implements SdkCreateLlmDTO {
  @ApiProperty({ description: 'Vendor slug.', example: 'anthropic', type: String, minLength: 1, maxLength: 100 })
  @IsString()
  @Length(1, 100)
  @Matches(/^[a-z0-9-]+$/)
  slug!: string;

  @ApiProperty({ description: 'Display name.', example: 'Anthropic', type: String, minLength: 1, maxLength: 200 })
  @IsString()
  @Length(1, 200)
  displayName!: string;
}

/**
 * Patch DTO for an existing LLM. The slug is the identity key and cannot
 * be changed after creation.
 */
export class UpdateLlmDTO extends PartialType(OmitType(CreateLlmDTO, ['slug'] as const)) {}

export class LlmRowDTO implements SdkLlmRowDTO {
  @ApiProperty({ description: 'LLM id.', type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ description: 'Vendor slug.', example: 'anthropic', type: String })
  slug!: string;

  @ApiProperty({ description: 'Display name.', example: 'Anthropic', type: String })
  displayName!: string;
}
