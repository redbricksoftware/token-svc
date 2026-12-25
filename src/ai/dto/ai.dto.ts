import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { AI_PROVIDERS, type AiProvider } from '../config/ai.config.js';

export class AiStatusDTO {
  @ApiProperty()
  enabled!: boolean;

  @ApiProperty()
  configured!: boolean;

  @ApiPropertyOptional({ enum: AI_PROVIDERS, nullable: true })
  provider!: AiProvider | null;

  @ApiPropertyOptional({ nullable: true })
  model!: string | null;

  @ApiProperty()
  mcpEnabled!: boolean;
}

export class AiSettingsDTO extends AiStatusDTO {
  @ApiProperty({ enum: ['db', 'env', 'none'] })
  source!: 'db' | 'env' | 'none';

  @ApiProperty()
  hasApiKey!: boolean;

  @ApiPropertyOptional({ nullable: true })
  baseUrl!: string | null;

  @ApiProperty()
  encryptionKeyConfigured!: boolean;

  @ApiPropertyOptional({ nullable: true })
  updatedAt!: string | null;
}

export class UpdateAiSettingsDTO {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ enum: AI_PROVIDERS, nullable: true })
  @IsOptional()
  @IsIn(AI_PROVIDERS)
  provider?: AiProvider | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  model?: string | null;

  @ApiPropertyOptional({ description: 'Plaintext provider API key (encrypted at rest via AES-256-GCM; pass null or empty string to clear).', nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  apiKey?: string | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  baseUrl?: string | null;
}

export class AiChatRequestDTO {
  @ApiProperty({ type: 'array', description: 'UI messages or model messages array compatible with Vercel AI SDK useChat().' })
  @IsArray()
  messages!: Array<Record<string, unknown>>;
}

export interface AiProposalDTO {
  id: string;
  action: string;
  status: 'pending_confirmation' | 'executed' | 'cancelled';
  targetOrgId: string | null;
  summary: string;
  dryRunDiff: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
  confirmEndpoint: string;
  cancelEndpoint: string;
}

export interface AiProposalConfirmResultDTO {
  proposalId: string;
  action: string;
  status: 'executed';
  result: unknown;
}
