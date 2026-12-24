import type {
  UpdateOrgBudgetConfigDTO as SdkUpdateOrgBudgetConfigDTO,
  OrgBudgetConfigDTO as SdkOrgBudgetConfigDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsNumberString,
  IsOptional,
  IsString,
  Length,
  Matches,
} from 'class-validator';

const moneyOpts = { description: 'Money amount in integer cents (BIGINT-safe string).', type: String, example: '10000000' };
const integerCentsMsg = { message: 'must be a whole-number string (digits only, e.g. "10000000")' };

export class UpdateOrgBudgetConfigDTO implements SdkUpdateOrgBudgetConfigDTO {
  @ApiProperty(moneyOpts)
  @IsNumberString({ no_symbols: true })
  @Matches(/^\d+$/, integerCentsMsg)
  yearlyWarningCents!: string;

  @ApiProperty(moneyOpts)
  @IsNumberString({ no_symbols: true })
  @Matches(/^\d+$/, integerCentsMsg)
  yearlyCutoffCents!: string;

  @ApiPropertyOptional(moneyOpts)
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  @Matches(/^\d+$/, integerCentsMsg)
  monthlyWarningCents?: string | null;

  @ApiPropertyOptional(moneyOpts)
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  @Matches(/^\d+$/, integerCentsMsg)
  monthlyCutoffCents?: string | null;

  @ApiPropertyOptional(moneyOpts)
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  @Matches(/^\d+$/, integerCentsMsg)
  weeklyWarningCents?: string | null;

  @ApiPropertyOptional(moneyOpts)
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  @Matches(/^\d+$/, integerCentsMsg)
  weeklyCutoffCents?: string | null;

  @ApiPropertyOptional(moneyOpts)
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  @Matches(/^\d+$/, integerCentsMsg)
  dailyWarningCents?: string | null;

  @ApiPropertyOptional(moneyOpts)
  @IsOptional()
  @IsNumberString({ no_symbols: true })
  @Matches(/^\d+$/, integerCentsMsg)
  dailyCutoffCents?: string | null;
}

export class OrgBudgetConfigDTO implements SdkOrgBudgetConfigDTO {
  @ApiProperty({ description: 'Owning organization id.', type: String, format: 'uuid' })
  orgId!: string;

  @ApiProperty(moneyOpts)
  yearlyWarningCents!: string;

  @ApiProperty(moneyOpts)
  yearlyCutoffCents!: string;

  @ApiPropertyOptional(moneyOpts)
  monthlyWarningCents!: string | null;

  @ApiPropertyOptional(moneyOpts)
  monthlyCutoffCents!: string | null;

  @ApiPropertyOptional(moneyOpts)
  weeklyWarningCents!: string | null;

  @ApiPropertyOptional(moneyOpts)
  weeklyCutoffCents!: string | null;

  @ApiPropertyOptional(moneyOpts)
  dailyWarningCents!: string | null;

  @ApiPropertyOptional(moneyOpts)
  dailyCutoffCents!: string | null;

  @ApiProperty({ description: 'ISO-4217 currency code copied from the org.', example: 'USD', type: String })
  @IsString()
  @Length(3, 3)
  @Matches(/^[A-Z]{3}$/)
  currency!: string;
}
