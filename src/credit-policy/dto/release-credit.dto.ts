import { ApiProperty } from '@nestjs/swagger';
import { IsDefined, IsUUID } from 'class-validator';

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
