/**
 * Why a credit reservation was refused in-band (200 + canProceed:false).
 *
 * A SUPERSET of the two values `TokenBudgetBlockerENUM` contributes to the
 * credit path — `CREDITS` and `BILLING` carry the IDENTICAL wire strings, so an
 * existing consumer that only understands those two is unaffected. The three
 * added values (TOK-BUG-041) exist because collapsing them into `CREDITS` told
 * svc's admission gate "you are out of credits" for three situations that are
 * nothing of the sort — and are recovered from differently:
 *
 *   IDEMPOTENCY_REPLAYED  retry under a spent key      → reserve under a NEW key
 *   IDEMPOTENCY_MISMATCH  retry re-estimated the cost  → release, re-reserve at the new amount
 *   STALE_PERIOD          hold outlived its period     → ops: the reaper is not running
 *
 * This enum is token-svc-owned (unlike `TokenBudgetBlockerENUM`, which lives in
 * shared-dto and is shared with the budget path) because the reserve response
 * DTO it types is token-svc-owned. Values are UPPERCASE per the naming
 * convention, and the casing is load-bearing — see TOKSVC-ARCH-005.
 */
export enum CreditReserveBlockerENUM {
  /** Over the effective limit (granted credits + POSTPAID overage cap). */
  CREDITS = 'CREDITS',
  /** Subscription inactive — SUSPENDED, or CANCELED past currentPeriodEnd. Outranks credit math. */
  BILLING = 'BILLING',
  /** The (org, idempotencyKey) hold is no longer live — already released, consumed, or reaper-expired. */
  IDEMPOTENCY_REPLAYED = 'IDEMPOTENCY_REPLAYED',
  /** Same key, DIFFERENT amount: the existing hold does not cover what this retry is asking for. */
  IDEMPOTENCY_MISMATCH = 'IDEMPOTENCY_MISMATCH',
  /** The key's hold belongs to an earlier billing period, so it gates nothing in the current one. */
  STALE_PERIOD = 'STALE_PERIOD',
}
