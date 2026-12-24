import type {
  TokenEstimateDTO as SdkTokenEstimateDTO,
  CreditEstimateRequestDTO as SdkCreditEstimateRequestDTO,
  CreditEstimateDTO as SdkCreditEstimateDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNumberString, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * the credit-denominated replacement for the retired
 * cents pre-flight, `POST /organizations/:orgId/token-svc/budget/check`.
 *
 * The old route answered two questions at once: "what will this call cost?"
 * (priced in the BROWSER, from public catalog micro-cents) and "may this org
 * proceed?" (the cents budget verdict). The cents dimension is gone, so the
 * two split: the verdict half is served by the existing
 * `GET .../token-svc/credit/balance` (`CreditVerdictDTO`), and the pricing
 * half is this pair.
 *
 * The conversion moved to the server deliberately. Credits are token-svc's
 * unit and the peg is its pricing data, so a browser cannot denominate a
 * charge without being handed the pricing internals it would need to do it —
 * and svc already owns the exact formula (`creditEstimate.ts`, contract-tested
 * against token-svc's own). Keeping one implementation is what stops the
 * estimate the user reads from drifting away from the charge they are billed.
 */
export class TokenEstimateDTO implements SdkTokenEstimateDTO {
  @ApiProperty({ description: 'Prompt tokens, BIGINT-safe stringified.', example: '12000' })
  @IsNumberString({ no_symbols: true })
  inputTokens!: string;

  @ApiProperty({ description: 'Completion tokens, BIGINT-safe stringified.', example: '800' })
  @IsNumberString({ no_symbols: true })
  outputTokens!: string;

  @ApiPropertyOptional({ description: 'Cache-write tokens, BIGINT-safe stringified. Absent means zero.', example: '0' })
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  cacheWriteTokens?: string;

  @ApiPropertyOptional({ description: 'Cache-read tokens, BIGINT-safe stringified. Absent means zero.', example: '0' })
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  cacheReadTokens?: string;
}

export class CreditEstimateRequestDTO implements SdkCreditEstimateRequestDTO {
  @ApiProperty({ description: 'Vendor slug as it appears in the public catalog.', example: 'anthropic' })
  @IsString()
  @MaxLength(128)
  llm!: string;

  @ApiProperty({ description: 'Model slug as it appears in the public catalog.', example: 'claude-sonnet-5-6' })
  @IsString()
  @MaxLength(256)
  model!: string;

  @ApiProperty({ description: 'Token counts to price.', type: () => TokenEstimateDTO })
  @ValidateNested()
  @Type(() => TokenEstimateDTO)
  estimate!: TokenEstimateDTO;
}

export class CreditEstimateDTO implements SdkCreditEstimateDTO {
  @ApiProperty({ description: 'False when the catalog has no current price for (llm, model) — the estimate is then null rather than a misleading zero.', type: Boolean })
  modelKnown!: boolean;

  /**
   * Null is a real answer, not an error, and the two null reasons are
   * deliberately NOT distinguished on the wire: an uncatalogued model
   * (`modelKnown: false`) and an unreadable credit peg (`modelKnown: true`)
   * both mean "we will not show a number we cannot stand behind". Showing a
   * confident `0` for either is the failure mode this field exists to avoid.
   */
  @ApiProperty({ description: 'Micro-credits (1 credit = 1_000_000) this call is estimated to consume, BIGINT-safe stringified. Null when it could not be priced.', example: '2500000', nullable: true })
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  estimatedCreditsMicro!: string | null;
}
