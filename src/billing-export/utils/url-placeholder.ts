/**
 * Stable stand-in for the `lineItemsUrl` field used ONLY when computing the
 * canonical payload hash — never embedded in the delivered webhook payload. The
 * outbound payload always carries the real signed CSV download URL; that URL is
 * volatile (re-minted per delivery with its own expiry), so hashing over it
 * would make the payload_hash unstable.
 *
 * BILL-5: both the build path (billing-export.service.ts) and the delivery path
 * (billing-delivery.service.ts) substitute `${URL_PLACEHOLDER}${runId}` into the
 * `lineItemsUrl` field before running canonicalJson, so the deterministic hash
 * depends on run identity rather than the signed URL. Both sites MUST use the
 * same constant or hash verification will fail every delivery.
 *
 * Centralised here (token-svc-14) so billing-export.service.ts and
 * billing-delivery.service.ts cannot drift.
 */
export const URL_PLACEHOLDER = 'signed-url-for:';
