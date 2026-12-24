import type {
  PostAdminUsageDTO as SdkPostAdminUsageDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PostUsageDTO } from './usageEvent.dto.js';

/**
 * Admin-scoped usage event payload. Used by backend services that authenticate
 * with an admin API key and specify the target organization in the body.
 */
export class PostAdminUsageDTO extends PostUsageDTO  implements SdkPostAdminUsageDTO{
  @ApiProperty({
    description: 'Target organization id; required because admin auth has no implicit org.',
    type: String,
    format: 'uuid',
  })
  @IsUUID()
  orgId!: string;

  @ApiPropertyOptional({
    description: 'When false, usage cost is still recorded for visibility but no credits are charged.',
    type: Boolean,
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  billable?: boolean;

  @ApiPropertyOptional({
    description: 'Optional classification explaining why a usage event was waived (e.g. "BYO", "INTERNAL", "TRIAL").',
    type: String,
    maxLength: 32,
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  waivedReason?: string;
}
