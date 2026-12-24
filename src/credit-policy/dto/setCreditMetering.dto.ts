import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class SetCreditMeteringDto {
  /** False lifts the credit limit: the org runs without one, and what it spends meanwhile is neither drawn from its credits nor billed. */
  @ApiProperty({ type: 'boolean' })
  @IsBoolean()
  metered!: boolean;

  @ApiProperty({ description: 'Why; kept with the change.', maxLength: 500 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

export class CreditMeteringResponseDto {
  @ApiProperty({ type: 'boolean' }) metered!: boolean;
  /** False when the org was already in this state, so nothing was recorded. */
  @ApiProperty({ type: 'boolean' }) changed!: boolean;
}
