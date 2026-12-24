import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type {
  CreateCreditRateCardDTO as SdkCreateCreditRateCardDTO,
  CreditRateCardDTO as SdkCreditRateCardDTO,
  PublishCreditRateCardDTO as SdkPublishCreditRateCardDTO,
  UpdateCreditRateCardDTO as SdkUpdateCreditRateCardDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { IsInt, IsNotEmpty, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import type { CreditRateCard } from '../entities/credit-rate-card.entity.js';

export class CreateCreditRateCardDto implements SdkCreateCreditRateCardDTO {
  @ApiProperty({ type: String, maxLength: 64, example: 'standard-claude' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(64)
  slug!: string;

  @ApiProperty({ type: String, maxLength: 16, example: '1.0' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(16)
  version!: string;

  @ApiProperty({ type: String, maxLength: 64, example: 'anthropic' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(64)
  llmSlug!: string;

  @ApiProperty({ type: String, maxLength: 128, example: 'claude-sonnet-4' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(128)
  modelSlug!: string;

  @ApiProperty({ type: Number, minimum: 1 })
  @IsInt()
  @Min(1)
  inPerCredit!: number;

  @ApiProperty({ type: Number, minimum: 1 })
  @IsInt()
  @Min(1)
  outPerCredit!: number;

  @ApiProperty({ type: Number, minimum: 1 })
  @IsInt()
  @Min(1)
  cacheReadPerCredit!: number;

  @ApiProperty({ type: Number, minimum: 1 })
  @IsInt()
  @Min(1)
  cacheWritePerCredit!: number;

  @ApiPropertyOptional({ type: Number, minimum: 0, default: 15000 })
  @IsOptional()
  @IsInt()
  @Min(0)
  marginTargetBps?: number;

  @ApiPropertyOptional({ type: Number, minimum: 0, default: 12000 })
  @IsOptional()
  @IsInt()
  @Min(0)
  marginFloorBps?: number;

  @ApiPropertyOptional({ type: String, maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  rateChangeNote?: string;
}

export class UpdateCreditRateCardDto implements SdkUpdateCreditRateCardDTO {
  @ApiProperty({ type: Number, minimum: 1 })
  @IsInt()
  @Min(1)
  expectedRevision!: number;

  @ApiPropertyOptional({ type: String, maxLength: 64 })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  llmSlug?: string;

  @ApiPropertyOptional({ type: String, maxLength: 128 })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  modelSlug?: string;

  @ApiPropertyOptional({ type: Number, minimum: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  inPerCredit?: number;

  @ApiPropertyOptional({ type: Number, minimum: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  outPerCredit?: number;

  @ApiPropertyOptional({ type: Number, minimum: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  cacheReadPerCredit?: number;

  @ApiPropertyOptional({ type: Number, minimum: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  cacheWritePerCredit?: number;

  @ApiPropertyOptional({ type: Number, minimum: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  marginTargetBps?: number;

  @ApiPropertyOptional({ type: Number, minimum: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  marginFloorBps?: number;

  @ApiPropertyOptional({ type: String, maxLength: 2000, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  rateChangeNote?: string | null;
}

export class PublishCreditRateCardDto implements SdkPublishCreditRateCardDTO {
  @ApiProperty({ type: Number, minimum: 1 })
  @IsInt()
  @Min(1)
  expectedRevision!: number;

  @ApiPropertyOptional({ type: String, maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  publishedBy?: string;
}

export function toCreditRateCardDTO(r: CreditRateCard): SdkCreditRateCardDTO {
  return {
    id: r.id,
    slug: r.slug,
    version: r.version,
    status: r.status,
    llmSlug: r.llmSlug,
    modelSlug: r.modelSlug,
    inPerCredit: r.inPerCredit,
    outPerCredit: r.outPerCredit,
    cacheReadPerCredit: r.cacheReadPerCredit,
    cacheWritePerCredit: r.cacheWritePerCredit,
    marginTargetBps: r.marginTargetBps,
    marginFloorBps: r.marginFloorBps,
    computedBlendedMarginBps: r.computedBlendedMarginBps,
    modelPriceIdAtPublish: r.modelPriceIdAtPublish,
    rateChangeNote: r.rateChangeNote,
    publishedAt: r.publishedAt ? r.publishedAt.toISOString() : null,
    publishedBy: r.publishedBy,
    createdAt: r.createdAt.toISOString(),
    revision: r.revision,
  };
}
