import { applyDecorators } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { ArrayMaxSize, IsArray, IsEmail, IsEnum, IsInt, IsOptional, IsString, IsUrl, Max, MaxLength, Min, MinLength, ValidationOptions } from 'class-validator';
import { IsPublicUrl } from '../../shared/validators/isPublicUrl.validator.js';
import { isWebhookUrlPolicyRelaxed } from '../../shared/webhook-url-policy.js';

// PRODUCTION: webhook targets must be public HTTPS URLs with a real TLD. The
// delivery-time SSRF guard (`assertPublicUrlAsync`) is the second, mandatory layer;
// this decorator is the input-shape layer. E2E ONLY: when the harness sets
// WEBHOOK_URL_POLICY_RELAXED=true the validator allows the loopback http listener
// (see src/shared/webhook-url-policy.ts for the full rationale and why this is a
// dedicated flag, not NODE_ENV).
function WebhookUrl(validationOptions?: ValidationOptions): PropertyDecorator {
  return isWebhookUrlPolicyRelaxed()
    ? IsUrl({ require_tld: false, require_protocol: true, protocols: ['http', 'https'] }, validationOptions)
    : applyDecorators(
        IsUrl({ require_tld: true, require_protocol: true, protocols: ['https'] }, validationOptions),
        IsPublicUrl({ protocols: ['https'], ...validationOptions }) as PropertyDecorator,
      );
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
