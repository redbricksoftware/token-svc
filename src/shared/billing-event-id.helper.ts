import { v5 as uuidv5 } from 'uuid';

/**
 * Fixed namespace UUID for every deterministic billing-event id token-svc
 * mints (RFC 4122 §4.3, UUIDv5 = SHA-1(namespace + name)). Frozen forever
 * once shipped — rotating it would silently mint a NEW id for every
 * already-fired alert, defeating svc-side dedup (`deriveBillingEventKey`)
 * for any alert whose delivery is mid-retry across the rollout.
 */
const BILLING_EVENT_ID_NAMESPACE = 'ce8b4ec8-d4f9-40ac-803a-89eb8f47eb2b';

/**
 * TOK-BUG-011 residual: `BillingEventDTO.eventId` (shared-dto v0.0.276+) lets
 * svc's `deriveBillingEventKey` dedupe on an EXACT producer-supplied id
 * (`id:<eventId>`) instead of falling back to a content hash. The id MUST be
 * STABLE across every retry/re-send of the SAME logical alert — a fresh
 * `randomUUID()` minted per attempt would give each retry a distinct key and
 * defeat receiver-side dedup entirely (the exact gap this closes: a crash
 * between `SvcNotifyClient.sendBillingEvent` succeeding and
 * `credit_alert_state.delivered_at` being stamped leaves a BullMQ retry — or
 * a Task-16 `reconcileUndelivered()` re-enqueue — re-entering
 * `CreditAlertDeliveryService.deliver()` with `deliveredAt` still null).
 *
 * Deterministic UUIDv5 hash of the credit alert's logical identity —
 * `orgId:periodKey:thresholdKind` — which is exactly `credit_alert_state`'s
 * composite primary key (see `CreditAlertState` entity + the evaluator's
 * claim-once `INSERT … ON CONFLICT (org_id, period_key, threshold_kind) DO
 * NOTHING`), so it uniquely names ONE fire of ONE threshold for ONE org's
 * billing period — never two different logical alerts, and never the same
 * alert twice under a different id. `reconcileUndelivered()` reconstructs a
 * `DeliverCreditAlertJob` from the SAME three DB columns and re-enqueues
 * through the SAME `deliver()` path, so it derives an identical id with no
 * extra wiring.
 *
 * Every producer of a DELIVER_CREDIT_ALERT send MUST derive through this one
 * function — never inline the hash or the `${orgId}:${periodKey}:${kind}`
 * template string at a call site — same discipline as
 * `planAllotmentIdempotencyKey` in `credit-period.helpers.ts`.
 */
export function deriveCreditAlertEventId(orgId: string, periodKey: string, thresholdKind: string): string {
  return uuidv5(`${orgId}:${periodKey}:${thresholdKind}`, BILLING_EVENT_ID_NAMESPACE);
}

/**
 * Id of a billing export for the receiver of its webhook: the same for every attempt to
 * deliver it. Not the run id alone, because running a period again keeps the row and
 * its id, and new figures must not be taken for a repetition of the old ones. The
 * payload hash leaves out the link, which is signed anew for each attempt.
 */
export function deriveBillingExportEventId(exportRunId: string, payloadHash: string): string {
  return uuidv5(`billing-export:${exportRunId}:${payloadHash}`, BILLING_EVENT_ID_NAMESPACE);
}

/** Id of the notice of one published tier rate to one org: the same for every attempt to send it. */
export function deriveRateChangeEventId(rateId: string, orgId: string): string {
  return uuidv5(`rate-change:${rateId}:${orgId}`, BILLING_EVENT_ID_NAMESPACE);
}
