import { ApiProperty } from '@nestjs/swagger';
import { IsDateString, IsNumberString, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Request body for POST /v1/admin/credit/peg.
 *
 * `creditValueMicroCents` follows the token-svc money convention (BOC-19 /
 * ReserveBudgetDto): a non-negative integer STRING, never a JS number (Number
 * loses precision above 2^53). CreditPricingService.setPeg only INSERTs
 * (append-only, immutable) — there is no update path.
 */
export class SetPegDTO {
  @ApiProperty({ type: 'string', description: 'USD value of one credit, in micro-cents (non-negative integer string). e.g. 990000 = $0.0099.' })
  @IsNumberString({ no_symbols: true })
  creditValueMicroCents!: string;

  @ApiProperty({ type: 'string', format: 'date-time', description: 'ISO-8601 timestamp this peg becomes effective.' })
  @IsDateString()
  effectiveFrom!: string;

  @ApiProperty({ type: 'string', required: false, description: 'Defaults to "admin" when omitted.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  createdBy?: string;
}
