import { describe, expect, it, jest } from '@jest/globals';
import type { INestApplicationContext } from '@nestjs/common';
import { BillingModeENUM, TokenSvcCreditGate, TokenSvcCreditLeaseManager } from '@redbricksoftware/token-svc-sdk';
import { BillingExportService } from '../billing-export/services/billing-export.service.js';
import { BillingTargetsService } from '../billing-targets/services/billing-targets.service.js';
import { CreditGateService } from '../credit-policy/services/credit-gate.service.js';
import { CreditReservationService } from '../credit-policy/services/credit-reservation.service.js';
import { TenantCryptoService } from '../crypto/tenant-crypto.service.js';
import { getRlsPrincipal } from '../db/rls/rls-context.js';
import { MeterCapService } from '../meters/services/meter-cap.service.js';
import { MeterEventsService } from '../meters/services/meter-events.service.js';
import { OrgHierarchyService } from '../organizations/services/org-hierarchy.service.js';
import { OrganizationsService } from '../organizations/services/organizations.service.js';
import { UsageAggregationService } from '../usage/services/usage-aggregation.service.js';
import { UsageService } from '../usage/services/usage.service.js';
import { wrapEmbeddedContext } from './embedded-client.js';

describe('embedded-client (wrapEmbeddedContext)', () => {
  it('binds RLS principal per call and plugs directly into TokenSvcCreditLeaseManager with zero HTTP hop', async () => {
    const seenPrincipals: Array<unknown> = [];

    const resSvc = {
      acquireLease: jest.fn(async () => {
        seenPrincipals.push(getRlsPrincipal());
        return {
          configured: true,
          canProceed: true,
          reservationId: 'emb-lease-1',
          blockedBy: null,
          boundWindow: null,
          billingMode: BillingModeENUM.PREPAID,
          allotmentCredits: 100n,
          grantedCredits: 100n,
          spentCredits: 0n,
          heldCredits: 50n,
          remainingCredits: 50n,
          overageCapCredits: null,
          effectiveLimitCredits: 100n,
          expiresAt: new Date(Date.now() + 60_000),
          leaseTtlMs: 60_000,
        };
      }),
      consume: jest.fn(async () => {
        seenPrincipals.push(getRlsPrincipal());
        return { consumed: true, status: 'consumed' };
      }),
      reserve: jest.fn(),
      release: jest.fn(),
      extend: jest.fn(),
      renewLease: jest.fn(),
    };

    const usageAgg = {
      getBreakdownByDimension: jest.fn(async () => {
        seenPrincipals.push(getRlsPrincipal());
        return { items: [], from: 'a', to: 'b', by: 'MODEL' };
      }),
    };

    const providers = new Map<unknown, unknown>([
      [CreditGateService, {}],
      [CreditReservationService, resSvc],
      [UsageService, {}],
      [UsageAggregationService, usageAgg],
      [MeterEventsService, {}],
      [MeterCapService, {}],
      [OrganizationsService, {}],
      [OrgHierarchyService, {}],
      [TenantCryptoService, {}],
      [BillingTargetsService, {}],
      [BillingExportService, {}],
    ]);

    const app = {
      get: (token: unknown) => providers.get(token),
      close: jest.fn(async () => undefined),
    } as unknown as INestApplicationContext;

    const embedded = wrapEmbeddedContext(app);
    const gate = new TokenSvcCreditGate({ transport: embedded.asCreditGateTransport() });
    const lease = new TokenSvcCreditLeaseManager({ gate, leaseChunkMicro: 50_000_000n });

    const h1 = await lease.authorize('org-embedded', '5000000');
    expect(h1.allowed).toBe(true);
    expect(h1.source).toBe('remote');

    const h2 = await lease.authorize('org-embedded', '5000000');
    expect(h2.allowed).toBe(true);
    expect(h2.source).toBe('lease');
    expect(resSvc.acquireLease).toHaveBeenCalledTimes(1);

    await embedded.usage.breakdown('org-embedded', { from: 'a', to: 'b', includeDescendants: true });
    await lease.drain();

    expect(seenPrincipals).toEqual([
      { scope: 'org', orgId: 'org-embedded' },
      { scope: 'org_subtree', orgId: 'org-embedded' },
      { scope: 'org', orgId: 'org-embedded' },
    ]);
  });
});
