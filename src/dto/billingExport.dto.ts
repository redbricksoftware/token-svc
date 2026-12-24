import type {
  TriggerBillingExportDTO as SdkTriggerBillingExportDTO,
  BillingExportBreakdownRowDTO as SdkBillingExportBreakdownRowDTO,
  BillingExportNotBilledDTO as SdkBillingExportNotBilledDTO,
  BillingExportLateUsageDTO as SdkBillingExportLateUsageDTO,
  BillingExportPeriodDTO as SdkBillingExportPeriodDTO,
  BillingExportPayloadDTO as SdkBillingExportPayloadDTO,
  BillingExportRunRowDTO as SdkBillingExportRunRowDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsNumberString, IsString, Length, Matches, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { TokenBillingExportStatusENUM } from '@redbricksoftware/token-svc-sdk/types';

const tokenOpts = { description: 'Integer token count (BIGINT-safe string).', type: String };
const moneyOpts = { description: 'Integer cents (BIGINT-safe string).', type: String };

export class TriggerBillingExportDTO implements SdkTriggerBillingExportDTO {
  @ApiProperty({ description: 'Calendar month to export, formatted YYYY-MM.', example: '2026-04', type: String })
  @IsString()
  @Length(7, 7)
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
  period!: string;
}

export class BillingExportBreakdownRowDTO implements SdkBillingExportBreakdownRowDTO {
  @ApiProperty({ description: 'LLM slug.', type: String, example: 'anthropic' })
  @IsString()
  llm!: string;

  @ApiProperty({ description: 'Model slug.', type: String, example: 'claude-sonnet-5-6' })
  @IsString()
  model!: string;

  @ApiProperty(tokenOpts) @IsNumberString({ no_symbols: true }) inputTokens!: string;
  @ApiProperty(tokenOpts) @IsNumberString({ no_symbols: true }) outputTokens!: string;
  @ApiProperty(tokenOpts) @IsNumberString({ no_symbols: true }) cacheWriteTokens!: string;
  @ApiProperty(tokenOpts) @IsNumberString({ no_symbols: true }) cacheReadTokens!: string;

  @ApiProperty(moneyOpts) @IsNumberString({ no_symbols: true }) costCents!: string;
}

/** Usage that is in no total: charged in credits, on the org's own key, or waived. For information. */
export class BillingExportNotBilledDTO implements SdkBillingExportNotBilledDTO {
  @ApiProperty({ description: 'credits: it was charged in credits. own_key: the vendor bills it to the org. waived: it is free.', enum: ['credits', 'own_key', 'waived'] })
  kind!: 'credits' | 'own_key' | 'waived';

  @ApiProperty(moneyOpts) costCents!: string;

  @ApiProperty({ description: 'Event count (BIGINT-safe string).', type: String })
  eventCount!: string;

  @ApiPropertyOptional({ description: 'Those with an unknown cost, if any (BIGINT-safe string).', type: String })
  unknownCostEventCount?: string;
}

/** Usage of an earlier month that was recorded after the export of that month. */
export class BillingExportLateUsageDTO implements SdkBillingExportLateUsageDTO {
  @ApiProperty({ description: 'The month it belongs to, YYYY-MM.', type: String, example: '2026-04' })
  month!: string;

  @ApiProperty(moneyOpts) totalCents!: string;

  @ApiProperty({ description: 'Event count (BIGINT-safe string).', type: String })
  eventCount!: string;

  @ApiProperty({ description: 'Cost breakdown by model.', type: () => [BillingExportBreakdownRowDTO] })
  breakdownByModel!: BillingExportBreakdownRowDTO[];

  @ApiPropertyOptional({ description: 'Only if there is any.', type: () => [BillingExportNotBilledDTO] })
  notBilled?: BillingExportNotBilledDTO[];
}

export class BillingExportPeriodDTO implements SdkBillingExportPeriodDTO {
  @ApiProperty({ description: 'Period start (inclusive UTC).', type: String, format: 'date-time' })
  start!: string;

  @ApiProperty({ description: 'Period end (exclusive UTC).', type: String, format: 'date-time' })
  end!: string;
}

export class BillingExportPayloadDTO implements SdkBillingExportPayloadDTO {
  @ApiProperty({ description: 'Owning org id.', type: String, format: 'uuid' })
  orgId!: string;

  @ApiProperty({ description: 'ISO-4217 currency code.', type: String, example: 'USD' })
  currency!: string;

  @ApiProperty({ description: 'Period covered by this export.', type: () => BillingExportPeriodDTO })
  period!: BillingExportPeriodDTO;

  @ApiProperty(moneyOpts) totalCostCents!: string;

  @ApiProperty({ description: 'Total event count in the period.', type: Number })
  eventCount!: number;

  @ApiProperty({ description: 'Cost breakdown by model.', type: () => [BillingExportBreakdownRowDTO] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BillingExportBreakdownRowDTO)
  breakdownByModel!: BillingExportBreakdownRowDTO[];

  @ApiProperty({ description: 'Presigned URL for the line-item CSV.', type: String })
  lineItemsUrl!: string;
}

export class BillingExportRunRowDTO implements SdkBillingExportRunRowDTO {
  @ApiProperty({ description: 'Run id.', type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ description: 'Owning org id.', type: String, format: 'uuid' })
  orgId!: string;

  @ApiProperty({ description: 'Period start (inclusive UTC).', type: String, format: 'date-time' })
  periodStart!: string;

  @ApiProperty({ description: 'Period end (exclusive UTC).', type: String, format: 'date-time' })
  periodEnd!: string;

  @ApiProperty(moneyOpts) totalCostCents!: string;

  @ApiProperty({ description: 'ISO-4217 currency code.', type: String, example: 'USD' })
  currency!: string;

  @ApiProperty({ description: 'Total event count.', type: Number })
  eventCount!: number;

  @ApiPropertyOptional({ description: 'Events to pay whose cost is not in the total, because their model has no price (BIGINT-safe string); absent from an older token-svc.', type: String })
  unknownCostEventCount?: string;

  @ApiPropertyOptional({ description: 'Late usage of earlier months, which is in the total.', type: () => [BillingExportLateUsageDTO] })
  lateUsage?: BillingExportLateUsageDTO[];

  @ApiPropertyOptional({ description: 'Usage that is not in the total; null for an older export, whose total has it.', type: () => [BillingExportNotBilledDTO], nullable: true })
  notBilled?: BillingExportNotBilledDTO[] | null;

  @ApiProperty({ description: 'Delivery status.', enum: TokenBillingExportStatusENUM, enumName: 'TokenBillingExportStatusENUM' })
  status!: TokenBillingExportStatusENUM;

  @ApiProperty({ description: 'Delivery attempts.', type: Number })
  attempts!: number;

  @ApiPropertyOptional({ description: 'Last delivery error.', type: String, nullable: true })
  lastError!: string | null;

  @ApiPropertyOptional({ description: 'Delivered-at ISO datetime.', type: String, format: 'date-time', nullable: true })
  deliveredAt!: string | null;

  @ApiProperty({ description: 'sha256 of canonicalized payload.', type: String })
  payloadHash!: string;

  @ApiProperty({ description: 'Run created-at ISO datetime.', type: String, format: 'date-time' })
  createdAt!: string;
}
