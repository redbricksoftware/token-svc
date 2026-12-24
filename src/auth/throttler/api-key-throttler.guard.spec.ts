/**
 * Unit tests for ApiKeyThrottlerGuard.getTracker.
 *
 * Tests the tracker-key logic in isolation without spinning up Redis or
 * Postgres. ThrottlerGuard base is instantiated with a no-op storage stub.
 */
import { ApiKeyThrottlerGuard, resolveAdminOrgId } from './api-key-throttler.guard.js';

// Minimal stub that satisfies ThrottlerGuard's constructor without real DI.
function makeGuard(): ApiKeyThrottlerGuard {
  // ThrottlerGuard requires options + storage injected; we only exercise
  // getTracker (a protected method), so we instantiate with empty stubs and
  // cast to access the method for testing.
  return new ApiKeyThrottlerGuard([] as never, {} as never, {} as never);
}

// Expose the protected getTracker method for unit testing.
function getTracker(guard: ApiKeyThrottlerGuard, req: Record<string, unknown>): Promise<string> {
  return (guard as unknown as { getTracker(r: Record<string, unknown>): Promise<string> }).getTracker(req);
}

describe('ApiKeyThrottlerGuard.getTracker', () => {
  let guard: ApiKeyThrottlerGuard;

  beforeEach(() => {
    guard = makeGuard();
  });

  it('buckets by key id when req.apiKey is present', async () => {
    const tracker = await getTracker(guard, { apiKey: { id: 'key-abc', scope: 'org' } });
    expect(tracker).toBe('key:key-abc');
  });

  it('buckets admin requests with body.orgId by orgId', async () => {
    const tracker = await getTracker(guard, {
      apiKey: { id: 'key-admin', scope: 'admin' },
      body: { orgId: 'org-123' },
    });
    expect(tracker).toBe('admin:org:org-123');
  });

  it('falls back to key id for admin requests without body.orgId', async () => {
    const tracker = await getTracker(guard, { apiKey: { id: 'key-admin', scope: 'admin' }, body: {} });
    expect(tracker).toBe('key:key-admin');
  });

  // AUTH-8 / Fix 1: when req.apiKey is absent (e.g. signed-URL CSV download),
  // must fall back to IP bucket — NOT a per-request UUID (which would make the
  // guard a no-op and leave the route unthrottled).
  it('falls back to ip:<req.ip> when req.apiKey is absent and req.ip is present', async () => {
    const tracker = await getTracker(guard, { ip: '1.2.3.4' });
    expect(tracker).toBe('ip:1.2.3.4');
  });

  it('uses ip:unknown bucket when req.apiKey and req.ip are both absent', async () => {
    const tracker = await getTracker(guard, {});
    expect(tracker).toBe('ip:unknown');
  });

  it('uses ip:unknown when req.ip is an empty string', async () => {
    const tracker = await getTracker(guard, { ip: '' });
    expect(tracker).toBe('ip:unknown');
  });

  it('does NOT return a per-request UUID when req.apiKey is absent', async () => {
    const t1 = await getTracker(guard, { ip: '10.0.0.1' });
    const t2 = await getTracker(guard, { ip: '10.0.0.1' });
    // Same IP must produce the same tracker (not a random UUID each time)
    expect(t1).toBe(t2);
    expect(t1).toMatch(/^ip:/);
  });

  // TOKSVC-PERF-002: reserve/release + usage-read + billing-export routes carry
  // orgId as a PATH param (some named :orgId, some :id) with an orgId-less DTO,
  // so the old body-only lookup made every one of them fall through to the
  // single shared admin-key bucket — a runaway org could starve every other
  // org's budget reserve/release calls.
  describe('per-org admin-route bucketing via path params', () => {
    it('buckets by req.params.orgId (e.g. budget reserve/release, admin usage reads)', async () => {
      const tracker = await getTracker(guard, {
        apiKey: { id: 'key-admin', scope: 'admin' },
        params: { orgId: 'org-123' },
        body: { estimatedCostCents: '500' },
      });
      expect(tracker).toBe('admin:org:org-123');
    });

    it('buckets by req.params.id when the route is under /v1/admin/organizations/ (e.g. budget-config, billing-export, csv-download)', async () => {
      const tracker = await getTracker(guard, {
        apiKey: { id: 'key-admin', scope: 'admin' },
        params: { id: 'org-456' },
        originalUrl: '/v1/admin/organizations/org-456/budget-config',
      });
      expect(tracker).toBe('admin:org:org-456');
    });

    it('does NOT treat an unrelated :id (e.g. admin-catalog modelId) as an org id outside the organizations prefix', async () => {
      const tracker = await getTracker(guard, {
        apiKey: { id: 'key-admin', scope: 'admin' },
        params: { id: 'model-789' },
        originalUrl: '/v1/admin/catalog/model-789/price-history',
      });
      // No org id resolvable → falls back to the shared admin-key bucket, same
      // as any other genuinely non-org-scoped admin route.
      expect(tracker).toBe('key:key-admin');
    });

    it('prefers req.params.orgId over req.body.orgId when both are present', async () => {
      const tracker = await getTracker(guard, {
        apiKey: { id: 'key-admin', scope: 'admin' },
        params: { orgId: 'org-from-param' },
        body: { orgId: 'org-from-body' },
      });
      expect(tracker).toBe('admin:org:org-from-param');
    });

    it('falls back to req.url when req.originalUrl is absent', async () => {
      const tracker = await getTracker(guard, {
        apiKey: { id: 'key-admin', scope: 'admin' },
        params: { id: 'org-789' },
        url: '/v1/admin/organizations/org-789/exports/run-1/signed-url',
      });
      expect(tracker).toBe('admin:org:org-789');
    });
  });
});

describe('resolveAdminOrgId', () => {
  it('returns undefined when no org id is resolvable anywhere', () => {
    expect(resolveAdminOrgId({})).toBeUndefined();
  });

  it('ignores empty-string param/body values', () => {
    expect(resolveAdminOrgId({ params: { orgId: '' }, body: { orgId: '' } })).toBeUndefined();
  });
});
