import { ApiProperty } from '@nestjs/swagger';
import { WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { ArrayMaxSize, IsArray, IsEmail, IsEnum, IsInt, IsOptional, IsString, isURL, Max, MaxLength, Min, MinLength, registerDecorator, ValidationOptions } from 'class-validator';
import { isPublicUrlLiteral } from '../../shared/validators/isPublicUrl.validator.js';
import { isWebhookUrlPolicyRelaxed } from '../../shared/webhook-url-policy.js';

// PRODUCTION: webhook targets must be public HTTPS URLs with a real TLD. The
// delivery-time SSRF guard (`assertPublicUrlAsync`) is the second, mandatory layer;
// this decorator is the input-shape layer. E2E / LOCAL DEV ONLY: when
// WEBHOOK_URL_POLICY_RELAXED=true the validator allows loopback http listeners
// (see src/shared/webhook-url-policy.ts for the full rationale and why this is a
// dedicated flag, not NODE_ENV). Evaluated at validation time (not decorator-
// registration time) so `.env` loaded by `ConfigModule.forRoot()` is respected
// under ESM.
function WebhookUrl(validationOptions?: ValidationOptions): PropertyDecorator {
  return (object: object, propertyName: string | symbol) => {
    registerDecorator({
      name: 'webhookUrl',
      target: object.constructor,
      propertyName: String(propertyName),
      options: validationOptions,
      validator: {
        validate(value: unknown): boolean {
          if (typeof value !== 'string') return false;
          if (isWebhookUrlPolicyRelaxed()) {
            return isURL(value, { require_tld: false, require_protocol: true, protocols: ['http', 'https'] });
          }
          return (
            isURL(value, { require_tld: true, require_protocol: true, protocols: ['https'] }) &&
            isPublicUrlLiteral(value, ['https'])
          );
        },
        defaultMessage(): string {
          const prop = String(propertyName);
          if (isWebhookUrlPolicyRelaxed()) {
            return `${prop} must be a valid http(s) URL`;
          }
          return `${prop}: must be a public https URL without embedded credentials or private IP addresses`;
        },
      },
    });
  };
}

// Webhook HMAC secrets: min 16 chars to prevent trivially-guessable secrets;
// max 256 chars to prevent oversized storage and header bloat (BOC-11).
const SECRET_MIN = 16;
const SECRET_MAX = 256;

export class UpdateWebhooksDto {
  @ApiProperty({ required: false }) @IsOptional() @WebhookUrl() alertWebhookUrl?: string | null;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MinLength(SECRET_MIN) @MaxLength(SECRET_MAX) alertWebhookSecret?: string | null;
  @ApiProperty({ required: false, type: [String], enum: WebhookEventTypeENUM }) @IsOptional() @IsArray() @ArrayMaxSize(32) @IsEnum(WebhookEventTypeENUM, { each: true }) alertEventFilter?: WebhookEventTypeENUM[] | null;
  @ApiProperty({ required: false }) @IsOptional() @WebhookUrl() billingWebhookUrl?: string | null;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MinLength(SECRET_MIN) @MaxLength(SECRET_MAX) billingWebhookSecret?: string | null;
  @ApiProperty({ required: false, type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(20) @IsEmail({}, { each: true }) @MaxLength(254, { each: true }) emailRecipients?: string[];
  @ApiProperty({ required: false }) @IsOptional() @IsInt() @Min(1) @Max(28) billingExportDayOfMonth?: number;
}
