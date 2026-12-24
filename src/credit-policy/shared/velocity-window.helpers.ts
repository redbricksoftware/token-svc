import { CreditCapWindowENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditCapWindow.enum';
import { endOfPeriodUTC, startOfDayUTC, startOfIsoWeekUTC } from '../../shared/period.helpers.js';

/**
 * FLUX-UX-1 C1 — the shared core of the velocity-cap ("tightest window")
 * verdict, used by BOTH `CreditGateService.creditVerdict` (the read-only
 * advisory + run-admission check) and `CreditReservationService.reserve` (the
 * atomic hold that gates Assist turns and diagnosis).
 *
 * One implementation on purpose. Those two paths already computed the same
 * period-limit expression independently once, drifted, and had to be
 * reconciled by the C5 fix (now the stored `metering` state). A cap that only the
 * run-admission path enforces is not a cap — every Assist turn would walk
 * straight through it — so the window bounds and the precedence rule live here
 * and neither caller re-derives them.
 *
 * What is deliberately NOT shared is the comparison operator. The advisory
 * verdict asks "is the org already at its limit?" (`used >= limit`, where
 * `used` is spend + outstanding holds), while reserve asks "would granting
 * THIS hold exceed it?" (`used > limit`, where `used` already includes the
 * requested amount). Those are the same intent expressed over different
 * inputs, and each path's existing period check already uses its own form.
 */

export interface VelocityWindowBounds {
  start: Date;
  end: Date;
}

/**
 * The DAY and WEEK bounds in effect at `at`, on the same UTC-calendar
 * boundaries the cents cutoffs used — midnight UTC, and the ISO week from
 * Monday 00:00 UTC. Reuses `period.helpers` rather than re-deriving them so
 * the credit caps and the retiring cents caps can never disagree about when a
 * day rolls over.
 *
 * Calendar-aligned rather than rolling (last 24h / last 7d) for the same
 * reason the cents system was: a user has to be able to predict when their cap
 * clears, and "resets at midnight UTC" is answerable in the UI without a
 * query. A rolling window is the stronger anti-burst guarantee but cannot be
 * explained in a form field.
 */
export function resolveVelocityWindows(at: Date): { day: VelocityWindowBounds; week: VelocityWindowBounds } {
  const dayStart = startOfDayUTC(at);
  const weekStart = startOfIsoWeekUTC(at);
  return {
    day: { start: dayStart, end: endOfPeriodUTC('day', dayStart) },
    week: { start: weekStart, end: endOfPeriodUTC('week', weekStart) },
  };
}

/**
 * The velocity-cap subset of a resolved policy — the only part these helpers
 * need. `undefined` is accepted alongside `null` and means the same thing:
 * `CreditPolicyService.getForOrg` always returns explicit nulls, but typing
 * the absent case out of existence would make every caller that builds a
 * policy-shaped object (fixtures, future partial reads) silently compare a
 * bigint against `undefined`.
 */
export interface VelocityCaps {
  dailyCutoffCredits?: bigint | null;
  weeklyCutoffCredits?: bigint | null;
}

/** Normalise an absent cap to null so `null` and `undefined` can never diverge. */
export function normalizeCap(cap: bigint | null | undefined): bigint | null {
  return cap ?? null;
}

/**
 * True when at least one cutoff is set. Both gates short-circuit on this: with
 * no caps configured they run the exact query set and verdict path they ran
 * before this feature existed, so the overwhelmingly common case pays nothing
 * — no extra window SUMs, and no behaviour to regress.
 */
export function hasVelocityCaps(caps: VelocityCaps): boolean {
  return normalizeCap(caps.dailyCutoffCredits) !== null || normalizeCap(caps.weeklyCutoffCredits) !== null;
}

/**
 * Which breached window to name in the verdict when more than one binds.
 *
 * Narrowest first: DAY, then WEEK, then PERIOD. The narrowest breached window
 * is both the most specific explanation ("you hit your daily cap", not "you're
 * out of credits") and, by construction, the one that clears soonest — so it
 * is the answer to the question the user is actually asking. Deterministic and
 * arithmetic-free on purpose; ranking by remaining headroom would make the
 * message depend on how far over each cap the org happens to be, which is not
 * something anyone can reason about from the UI.
 *
 * Returns null when nothing is breached — `boundWindow` is meaningful only
 * alongside a CREDITS refusal.
 */
export function pickBoundWindow(breaches: { day: boolean; week: boolean; period: boolean }): CreditCapWindowENUM | null {
  if (breaches.day) return CreditCapWindowENUM.DAY;
  if (breaches.week) return CreditCapWindowENUM.WEEK;
  if (breaches.period) return CreditCapWindowENUM.PERIOD;
  return null;
}
