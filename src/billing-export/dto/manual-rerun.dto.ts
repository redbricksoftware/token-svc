import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';

export class ManualRerunDto {
  @ApiProperty({
    description:
      'Month to (re)run, in YYYY-MM format (UTC). The export covers the calendar ' + 'month starting on the 1st day of this month. Must be a past month ' + '(periods >= the current month are rejected as incomplete). ' + 'Year must be 2000 or later.',
    example: '2024-01',
  })
  @IsString()
  // BILL-9 (revised): require year 20xx–29xx so that 0000-01, 0001-01, etc. are
  // rejected at the DTO layer before they reach the controller. The controller
  // additionally enforces year >= 2000 as defence-in-depth.
  @Matches(/^(2[0-9]{3})-(0[1-9]|1[0-2])$/, {
    message: 'period must be a valid YYYY-MM in 2000–2999 (month 01–12)',
  })
  period!: string;
}
