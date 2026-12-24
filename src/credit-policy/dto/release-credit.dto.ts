import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsDefined, IsInt, IsNumberString, IsOptional, IsUUID, Max, Min } from 'class-validator';

/**
 * TOK-BUG-002 — request body for POST .../credit/release and .../credit/consume.
 * Both are idempotent: a reservation already released/consumed (or absent) is a no-op.
 */
export class ReleaseCreditDto {
  @ApiProperty({ type: 'string', format: 'uuid', description: 'The reservationId returned by /credit/reserve.' })
  @IsDefined()
  @IsUUID()
  reservationId!: string;
}

export class ConsumeCreditDto extends ReleaseCreditDto {
  @ApiPropertyOptional({ type: 'string', description: 'Optional actual settled amount in micro-credits; unused hold delta is released atomically.' })
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  actualCreditsMicro?: string;
}

export class ExtendCreditDto extends ReleaseCreditDto {
  @ApiPropertyOptional({ type: 'number', minimum: 1000, maximum: 86_400_000, description: 'Optional custom TTL in ms (clamped to [1000, 86400000]).' })
  @IsOptional()
  @IsInt()
  @Min(1000)
  @Max(86_400_000)
  ttlMs?: number;
}
