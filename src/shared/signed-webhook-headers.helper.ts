import { signWebhookBody } from '@redbricksoftware/token-svc-shared-dto/network';

/**
 * Outbound webhook HMAC headers.
 *
 * Prefix is configurable via `WEBHOOK_HEADER_PREFIX` (default `X-TokenSvc`):
 * - `<prefix>-Timestamp`: Unix seconds when this attempt was sent
 * - `<prefix>-Event-Id`: stable idempotency id for the event
 * - `<prefix>-Signature-V2`: `sha256=<hex HMAC-SHA256 of "v2.<timestamp>.<eventId>.<body>">`
 * - `<prefix>-Signature`: `sha256=<hex HMAC-SHA256 of "<body>">` (legacy)
 */
export function resolveWebhookHeaderPrefix(): string {
  const raw = process.env.WEBHOOK_HEADER_PREFIX?.trim();
  return raw && raw.length > 0 ? raw : 'X-TokenSvc';
}

export function signedWebhookHeaders(body: string, secret: string, eventId: string): Record<string, string> {
  const prefix = resolveWebhookHeaderPrefix();
  const timestamp = String(Math.floor(Date.now() / 1000));
  return {
    'content-type': 'application/json',
    [`${prefix}-Signature`]: signWebhookBody(body, secret),
    [`${prefix}-Timestamp`]: timestamp,
    [`${prefix}-Event-Id`]: eventId,
    [`${prefix}-Signature-V2`]: signWebhookBody(`v2.${timestamp}.${eventId}.${body}`, secret),
  };
}
