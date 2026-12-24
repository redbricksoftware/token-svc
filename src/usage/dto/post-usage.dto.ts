import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PostUsageDTO } from '@redbricksoftware/token-svc-shared-dto/token-svc/usageEvent.dto';

export class PostUsageDto extends PostUsageDTO {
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
}
