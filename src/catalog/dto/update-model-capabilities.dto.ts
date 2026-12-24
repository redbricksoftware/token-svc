import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsInt, Min } from 'class-validator';

/**
 * Full-set capability update body — all 5 fields required (no partial patch;
 * an admin correcting one flag must re-affirm the other 4 so a stale/unknown
 * flag can never sneak past the tier-routing capability floor unnoticed).
 */
export class UpdateModelCapabilitiesDto {
  @ApiProperty() @IsInt() @Min(0) maxContextTokens!: number;
  @ApiProperty() @IsBoolean() supportsToolCalling!: boolean;
  @ApiProperty() @IsBoolean() supportsStructuredOutput!: boolean;
  @ApiProperty() @IsBoolean() supportsStreaming!: boolean;
  @ApiProperty() @IsBoolean() supportsVision!: boolean;
}
