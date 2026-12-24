import type {
  EstimateDTO as SdkEstimateDTO,
  BudgetCheckDTO as SdkBudgetCheckDTO,
  BudgetRemainingDTO as SdkBudgetRemainingDTO,
  BudgetVerdictDTO as SdkBudgetVerdictDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsDefined,
  IsNumberString,
  IsOptional,
  IsString,
  ValidateNested,
  MaxLength,
} from 'class-validator';
import { TokenBudgetBlockerENUM } from '@redbricksoftware/token-svc-sdk/types';

const tokenOpts = { description: 'Integer token count (BIGINT-safe string).', type: String, example: '1000' };

export class EstimateDTO implements SdkEstimateDTO {
  @ApiProperty(tokenOpts)
  @IsDefined()
  @IsNumberString({ no_symbols: true })
  @MaxLength(18)
  inputTokens!: string;

  @ApiProperty(tokenOpts)
  @IsDefined()
  @IsNumberString({ no_symbols: true })
  @MaxLength(18)
  outputTokens!: string;

  @ApiPropertyOptional(tokenOpts)
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  @MaxLength(18)
  cacheWriteTokens?: string;

  @ApiPropertyOptional(tokenOpts)
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  @MaxLength(18)
  cacheReadTokens?: string;
}

export class BudgetCheckDTO implements SdkBudgetCheckDTO {
  // llm / model are only required WHEN an estimate is supplied. A bare
  // POST /budget/check {} is a valid "what's my balance" query — svc uses it
  // to drive the usage widget. Service-layer guard re-validates when estimate
  // is present.
  @ApiPropertyOptional({ description: 'LLM slug. Required when estimate is provided.', example: 'anthropic', type: String })
  @IsOptional()
  @IsString()
  llm?: string;

  @ApiPropertyOptional({ description: 'Model slug. Required when estimate is provided.', example: 'claude-sonnet-5-6', type: String })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiPropertyOptional({ description: 'Optional estimate to weigh in the verdict.', type: () => EstimateDTO })
  @IsOptional()
  @ValidateNested()
  @Type(() => EstimateDTO)
  estimate?: EstimateDTO;
}

export class BudgetRemainingDTO implements SdkBudgetRemainingDTO {
  @ApiProperty({ description: 'Cents remaining for the daily cap; null if no daily cap.', type: String, nullable: true })
  day!: string | null;

  @ApiProperty({ description: 'Cents remaining for the weekly cap; null if no weekly cap.', type: String, nullable: true })
  week!: string | null;

  @ApiProperty({ description: 'Cents remaining for the monthly cap; null if no monthly cap.', type: String, nullable: true })
  month!: string | null;

  @ApiProperty({ description: 'Cents remaining for the yearly cap; null if no yearly cap.', type: String, nullable: true })
  year!: string | null;
}

export class BudgetVerdictDTO implements SdkBudgetVerdictDTO {
  @ApiProperty({ description: 'True when the org has a budget config row; false means no cap enforced.', type: Boolean })
  configured!: boolean;

  @ApiProperty({ description: 'True when the call may proceed under all configured caps.', type: Boolean })
  canProceed!: boolean;

  @ApiProperty({ description: 'True when current spend (plus estimate, if any) crosses any configured warning threshold.', type: Boolean })
  warningTriggered!: boolean;

  @ApiProperty({ description: 'Period that would be exceeded; null when canProceed is true.', enum: TokenBudgetBlockerENUM, enumName: 'TokenBudgetBlockerENUM', nullable: true })
  blockedBy!: TokenBudgetBlockerENUM | null;

  @ApiProperty({ description: 'ISO-4217 currency code.', example: 'USD', type: String })
  currency!: string;

  // TOKSVC-ARCH-005: token-svc's producer (BudgetService.check()) only sets
  // this when the request body carried an `estimate` — omitted entirely
  // (not '0') on a bare balance-only check. Was incorrectly required here.
  @ApiPropertyOptional({ description: 'Estimated cents for the supplied estimate; absent when no estimate was provided.', type: String, example: '12345' })
  estimatedCostCents?: string;

  @ApiProperty({ description: 'Remaining cents per period.', type: () => BudgetRemainingDTO })
  remaining!: BudgetRemainingDTO;

  // TOKSVC-ARCH-005 / ASMISC-24: the org's configured cutoff cap per period
  // (string-cents, or null when uncapped). Lets a consumer build a
  // budget-exceeded error without a secondary budget-config round-trip.
  // Always present (all-null for an unconfigured org) — the producer never
  // omits it, so this is required rather than optional.
  @ApiProperty({ description: "Configured cutoff cap per period; all-null when the org has no budget config.", type: () => BudgetRemainingDTO })
  cap!: BudgetRemainingDTO;
}
