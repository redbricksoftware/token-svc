import { ApiProperty } from '@nestjs/swagger';
import { IsDefined, IsNumberString, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/**
 * TOK-BUG-002 — request body for POST .../credit/reserve.
 *
 * `amountCreditsMicro` is a POSITIVE integer STRING of MICRO-credits
 * (1 credit = 1_000_000 micro-credits — the same unit as
 * usage_events.credits_charged_micro), validated with
 * @IsNumberString({ no_symbols: true }) and converted to bigint at the service
 * boundary. NEVER a JS number — Number loses precision above 2^53 and would
 * corrupt a large hold.
 *
 * Zero is rejected here as well as at the service boundary: `no_symbols` alone
 * accepts '0', and a zero-sized hold reserves nothing while still consuming the
 * (org, idempotencyKey) slot — see `parseReserveAmountMicro`.
 */
export class ReserveCreditDto {
  @ApiProperty({ type: 'string', description: 'Positive integer string of MICRO-credits to reserve (1 credit = 1e6).' })
  @IsDefined()
  @IsNumberString({ no_symbols: true })
  @Matches(/^0*[1-9]\d*$/, { message: 'amountCreditsMicro must be a positive integer string of micro-credits' })
  amountCreditsMicro!: string;

  @ApiProperty({ type: 'string', required: false, description: 'Caller-supplied dedup key; a retry returns the original reservation.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  idempotencyKey?: string;
}
