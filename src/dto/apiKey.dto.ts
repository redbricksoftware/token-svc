import type {
  CreateOrgApiKeyDTO as SdkCreateOrgApiKeyDTO,
  OrgApiKeyIssuedDTO as SdkOrgApiKeyIssuedDTO,
  ApiKeyRowDTO as SdkApiKeyRowDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, Length } from 'class-validator';
import { TokenApiKeyScopeENUM } from '@redbricksoftware/token-svc-sdk/types';

export class CreateOrgApiKeyDTO implements SdkCreateOrgApiKeyDTO {
  @ApiProperty({ description: 'Human-friendly key label.', example: 'primary', type: String, minLength: 1, maxLength: 200 })
  @IsString()
  @Length(1, 200)
  name!: string;
}

export class OrgApiKeyIssuedDTO implements SdkOrgApiKeyIssuedDTO {
  @ApiProperty({ description: 'Key id.', type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ description: 'First 12 chars of plaintext (also stored).', example: 'tok_live_AB', type: String })
  keyPrefix!: string;

  @ApiProperty({ description: 'FULL plaintext key. Returned exactly once at creation; never stored.', example: 'tok_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345', type: String })
  plaintext!: string;

  @ApiProperty({ description: 'Display name.', example: 'primary', type: String })
  name!: string;

  @ApiProperty({ description: 'Key scope.', enum: TokenApiKeyScopeENUM, enumName: 'TokenApiKeyScopeENUM' })
  scope!: TokenApiKeyScopeENUM;

  @ApiProperty({ description: 'Created-at ISO datetime.', type: String, format: 'date-time' })
  createdAt!: string;
}

export class ApiKeyRowDTO implements SdkApiKeyRowDTO {
  @ApiProperty({ description: 'Key id.', type: String, format: 'uuid' })
  id!: string;

  @ApiPropertyOptional({ description: 'Owning org id; null for admin keys.', type: String, format: 'uuid', nullable: true })
  orgId!: string | null;

  @ApiProperty({ description: 'Human-friendly key label.', example: 'primary', type: String })
  name!: string;

  @ApiProperty({ description: 'First 12 chars of the plaintext key.', example: 'tok_live_AB', type: String })
  keyPrefix!: string;

  @ApiProperty({ description: 'Key scope.', enum: TokenApiKeyScopeENUM, enumName: 'TokenApiKeyScopeENUM' })
  scope!: TokenApiKeyScopeENUM;

  @ApiPropertyOptional({ description: 'Last time the key authenticated a request.', type: String, format: 'date-time', nullable: true })
  lastUsedAt!: string | null;

  @ApiPropertyOptional({ description: 'Revocation timestamp; null if active.', type: String, format: 'date-time', nullable: true })
  revokedAt!: string | null;

  @ApiProperty({ description: 'Created-at ISO datetime.', type: String, format: 'date-time' })
  createdAt!: string;
}
