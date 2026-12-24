import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PostAdminUsageDTO } from '../../dto/postAdminUsage.dto.js';

export class PostAdminUsageDto extends PostAdminUsageDTO {
  @ApiProperty({ description: 'Model slug. Without a price in the catalog the usage is kept and its cost is unknown.', type: String, maxLength: 2048, example: 'claude-sonnet-4' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(2048)
  declare model: string;

  @ApiPropertyOptional({
    description: 'Optional reservationId from POST /v1/admin/organizations/:orgId/credit/reserve; consumed atomically in the same transaction.',
    type: String,
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  creditReservationId?: string;

  @ApiPropertyOptional({
    description: 'Optional published credit rate card slug to convert token counts into credits.',
    type: String,
    maxLength: 64,
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  rateCardSlug?: string;
}
