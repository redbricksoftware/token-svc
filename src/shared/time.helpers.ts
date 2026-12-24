/**
 * Maximum allowed future skew for caller-supplied timestamps (e.g. occurredAt).
 * Events more than 5 minutes in the future are rejected to prevent arbitrary
 * period-rollup pollution from buggy or hostile callers.
 *
 * Shared between UsageService and ConnectorUsageService so the two record paths
 * stay in lockstep.
 */
export const FUTURE_SKEW_MS = 5 * 60_000; // 5 minutes

/**
 * Maximum allowed PAST skew for caller-supplied occurredAt on the ORG-SCOPED
 * self-reporting path (POST /v1/usage, org API key — UsageService.record with
 * no creditCtx). Without a lower bound, a key-holder could backdate events into
 * an old, under-cutoff period and route around the current period's budget
 * hard-cutoff (roulette finding M1, 2026-07-10). 24h tolerates realistic
 * delivery delay (client retries, queue backlog) while capping cutoff-bypass
 * exposure to roughly one closed day period.
 *
 * The admin path (creditCtx present — svc's runEventsConsumer posting to
 * /v1/admin/usage) is intentionally NOT past-bounded: late reconciliation and
 * point-in-time pricing (CatalogService.resolvePriceAt) depend on backfill.
 */
export const PAST_SKEW_MS = 24 * 60 * 60_000; // 24 hours
