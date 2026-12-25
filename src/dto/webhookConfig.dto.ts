import {
  WebhookEventTypeENUM,
  type UpdateOrgWebhooksDTO as SdkUpdateOrgWebhooksDTO,
  type OrgWebhooksDTO as SdkOrgWebhooksDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsEmail,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { IsPublicUrl } from '../shared/validators/isPublicUrl.validator.js';

export class UpdateOrgWebhooksDTO implements SdkUpdateOrgWebhooksDTO {
  // DTO-SEC-002/SEC-007: these are org-admin-controlled outbound targets that
  // token-svc POSTs signed alert/billing payloads to. Every other admin-
  // supplied outbound URL in this package (12+ credential DTOs, Ollama, LDAP)
  // uses @IsPublicUrl to reject private/loopback/IMDS hosts at rest — plain
  // @IsUrl let an org admin point these at internal infrastructure.
  @ApiPropertyOptional({ description: 'Alert webhook URL (HTTPS, public host only). Null removes it.', example: 'https://hooks.example.com/alerts', type: String, nullable: true })
  @IsPublicUrl({ protocols: ['https'] })
  @IsOptional()
  alertWebhookUrl?: string | null;

  @ApiPropertyOptional({ description: 'HMAC-SHA256 secret for alert webhook (32–256 chars). Null removes it.', type: String, nullable: true, minLength: 32, maxLength: 256 })
  @IsString()
  @IsOptional()
  @MinLength(32)
  @MaxLength(256)
  alertWebhookSecret?: string | null;

  @ApiPropertyOptional({ description: 'Optional allowlist of alert webhook event types. Null/empty delivers all.', type: [String], enum: WebhookEventTypeENUM, nullable: true })
  @IsOptional()
  @IsArray()
  @IsEnum(WebhookEventTypeENUM, { each: true })
  alertEventFilter?: WebhookEventTypeENUM[] | null;

  @ApiPropertyOptional({ description: 'Billing-export webhook URL (HTTPS, public host only). Null removes it.', example: 'https://hooks.example.com/billing', type: String, nullable: true })
  @IsPublicUrl({ protocols: ['https'] })
  @IsOptional()
  billingWebhookUrl?: string | null;

  @ApiPropertyOptional({ description: 'HMAC-SHA256 secret for billing webhook (32–256 chars). Null removes it.', type: String, nullable: true, minLength: 32, maxLength: 256 })
  @IsString()
  @IsOptional()
  @MinLength(32)
  @MaxLength(256)
  billingWebhookSecret?: string | null;

  @ApiPropertyOptional({ description: 'Recipients for cap alerts and billing-export emails.', type: [String], example: ['ops@acme.com'] })
  @IsArray()
  @IsOptional()
  @IsEmail({}, { each: true })
  emailRecipients?: string[];

  @ApiPropertyOptional({ description: 'Day of month for the monthly billing export (1-28).', example: 1, type: Number, minimum: 1, maximum: 28 })
  @IsInt()
  @IsOptional()
  @Min(1)
  @Max(28)
  billingExportDayOfMonth?: number;
}

export class OrgWebhooksDTO implements SdkOrgWebhooksDTO {
  @ApiProperty({ description: 'Owning org id.', type: String, format: 'uuid' })
  orgId!: string;

  @ApiPropertyOptional({ description: 'Alert webhook URL.', type: String, nullable: true })
  alertWebhookUrl!: string | null;

  @ApiProperty({ description: 'True when an alert-webhook secret has been set (the secret itself is never returned).', type: Boolean })
  alertWebhookConfigured!: boolean;

  @ApiPropertyOptional({ description: 'Optional allowlist of alert webhook event types.', type: [String], enum: WebhookEventTypeENUM, nullable: true })
  alertEventFilter?: WebhookEventTypeENUM[] | null;

  @ApiPropertyOptional({ description: 'Billing-export webhook URL.', type: String, nullable: true })
  billingWebhookUrl!: string | null;

  @ApiProperty({ description: 'True when a billing-webhook secret has been set.', type: Boolean })
  billingWebhookConfigured!: boolean;

  @ApiProperty({ description: 'Recipients for cap alerts and billing-export emails.', type: [String], example: ['ops@acme.com'] })
  emailRecipients!: string[];

  @ApiProperty({ description: 'Day of month for the monthly billing export.', example: 1, type: Number })
  billingExportDayOfMonth!: number;
}
