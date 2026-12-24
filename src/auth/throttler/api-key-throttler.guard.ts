import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * Per-API-key throttler guard.
 *
 * Trackers are scoped to the resolved API key id (set on `req.apiKey` by
 * OrgApiKeyGuard / AdminApiKeyGuard). Auth guards MUST run BEFORE this guard
 * — apply via `@UseGuards(<AuthGuard>, ApiKeyThrottlerGuard)` in that order.
 *
 * Both named throttlers ('org' and 'admin') are configured at module level
 * with different limits. Each route opts into exactly one via
 * `@SkipThrottle({ admin: true })` (org-only routes) or
 * `@SkipThrottle({ org: true })` (admin-only routes).
 *
 * When req.apiKey is absent (AUTH-8): most routes with this guard are
 * preceded by an auth guard that always sets req.apiKey, so this path is
 * rarely reached. The one intentional exception is the signed-URL CSV
 * download route (`GET …/exports/:exportId.csv`), which is authenticated
 * purely by a JWT signature on the query-string — no API-key auth guard —
 * and uses this guard alone for rate-limiting (BILL-8). For that route,
 * falling back to req.ip correctly throttles by client IP.
 *
 * Fallback priority when req.apiKey is absent:
 *  1. req.ip is a non-empty string  → `ip:<req.ip>` (per-client throttle)
 *  2. req.ip is missing/empty       → `ip:unknown` (shared "no-IP" bucket,
 *     fails CLOSED — all no-IP requests share one bucket, which is strict
 *     but correct; a per-request UUID would make this guard a no-op).
 *
 * Note: a shared IP bucket is less granular than per-key (NAT/proxy clients
 * share a limit), but that is acceptable for the signed-URL download path
 * where no API key is available. It is strictly better than per-UUID (no-op).
 *
 * Admin-scoped routes that operate on a specific org throttle per-orgId rather
 * than per-key. This prevents a single runaway org from exhausting the shared
 * admin key's bucket and starving all other orgs (TOKSVC-PERF-002).
 *
 * Org-id resolution order for admin-scoped requests (see #resolveAdminOrgId):
 *  1. `req.params.orgId` — the reserve/release and usage-read routes carry the
 *     target org as a PATH param (`ReserveBudgetDto`/`ReleaseBudgetDto` and the
 *     usage-read query carry no orgId field at all).
 *  2. `req.params.id` — but ONLY when the URL is under
 *     `/v1/admin/organizations/...`. Several controllers in that family
 *     (admin-organizations, admin-billing-export, admin-csv-download) name the
 *     same org path param `:id` rather than `:orgId`. Scoping this fallback to
 *     that URL prefix avoids mis-treating an unrelated `:id` (e.g.
 *     admin-catalog's `:id` model id) as an org id.
 *  3. `req.body.orgId` — legacy fallback for any admin route that still passes
 *     org id in the body.
 *  4. None of the above → `key:<adminKeyId>` (unchanged): genuinely
 *     non-org-scoped admin routes (api-key issue/list/revoke, catalog pricing,
 *     health) correctly continue to share the single admin key's bucket —
 *     there is no org to isolate by.
 */
@Injectable()
export class ApiKeyThrottlerGuard extends ThrottlerGuard {
  protected getTracker(req: Record<string, unknown>): Promise<string> {
    const apiKey = req.apiKey as { id?: string; scope?: 'org' | 'admin' } | undefined;
    if (apiKey?.scope === 'admin') {
      const orgId = resolveAdminOrgId(req);
      if (orgId) return Promise.resolve(`admin:org:${orgId}`);
    }
    if (apiKey?.id) return Promise.resolve(`key:${apiKey.id}`);
    // No resolved API key (e.g. signed-URL CSV download route): throttle by
    // client IP. Falls back to a shared "no-IP" bucket when req.ip is absent
    // rather than a per-request UUID, so this guard never becomes a no-op.
    const ip = req.ip as string | undefined;
    return Promise.resolve(`ip:${ip && ip.length > 0 ? ip : 'unknown'}`);
  }
}

const ORGANIZATIONS_ADMIN_PREFIX = '/v1/admin/organizations/';

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Exported for unit testing in isolation. */
export function resolveAdminOrgId(req: Record<string, unknown>): string | undefined {
  const params = req.params as Record<string, unknown> | undefined;
  const path = (req.originalUrl ?? req.url ?? '') as string;
  const isOrgScopedAdminRoute = path.startsWith(ORGANIZATIONS_ADMIN_PREFIX);

  const paramOrgId = nonEmptyString(params?.orgId) ?? (isOrgScopedAdminRoute ? nonEmptyString(params?.id) : undefined);
  if (paramOrgId) return paramOrgId;

  return nonEmptyString((req.body as { orgId?: unknown } | undefined)?.orgId);
}
