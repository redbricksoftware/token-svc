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

  it('wires credit, usage, meters, organizations, billing, and close with proper RLS principals', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const orgEntity = {
      id: 'org-1',
      name: 'Acme',
      currency: 'USD',
      isActive: true,
      billingExportDayOfMonth: 1,
      createdAt: now,
      updatedAt: now,
    };
    const baseReserve = {
      configured: true,
      canProceed: true,
      reservationId: 'r1',
      blockedBy: null,
      boundWindow: null,
      billingMode: BillingModeENUM.PREPAID,
      allotmentCredits: 10n,
      grantedCredits: 10n,
      spentCredits: 0n,
      heldCredits: 1n,
      remainingCredits: 9n,
      overageCapCredits: null,
      effectiveLimitCredits: 10n,
      expiresAt: now,
      leaseTtlMs: 30_000,
    };
    const gateSvc = {
      creditVerdict: jest.fn(async () => ({
        configured: true,
        canProceed: true,
        blockedBy: null,
        boundWindow: null,
        billingMode: BillingModeENUM.PREPAID,
        allotmentCredits: 10n,
        grantedCredits: 10n,
        spentCredits: 0n,
        heldCredits: 0n,
        remainingCredits: 10n,
        overageCapCredits: null,
        effectiveLimitCredits: 10n,
      })),
    };
    const resSvc = {
      reserve: jest.fn(async () => baseReserve),
      consume: jest.fn(async () => ({ consumed: true, status: 'consumed' })),
      release: jest.fn(async () => ({ released: true, status: 'released' })),
      extend: jest.fn(async () => ({ extended: true, status: 'held', expiresAt: now })),
      acquireLease: jest.fn(async () => baseReserve),
      renewLease: jest.fn(async () => ({ ...baseReserve, settledStatus: 'consumed', releasedDeltaMicro: '0' })),
    };
    const usageSvc = {
      record: jest.fn(async () => ({ event: { id: 'ev-1', costCents: 42n } })),
    };
    const usageAgg = {
      getBreakdownByDimension: jest.fn(async () => ({ items: [] })),
    };
    const meterEvents = {
      record: jest.fn(async () => ({ id: 'me-1' })),
    };
    const meterCaps = {
      check: jest.fn(async () => ({ allowed: true })),
    };
    const orgsSvc = {
      create: jest.fn(async () => orgEntity),
    };
    const hierarchySvc = {
      reparent: jest.fn(async () => orgEntity),
      getTree: jest.fn(async () => ({ id: 'org-1', children: [] })),
      listDescendants: jest.fn(async () => []),
    };
    const cryptoSvc = {
      rotateOrgKey: jest.fn(async () => ({ orgId: 'org-1', keyVersion: 2 })),
    };
    const billingTargets = {
      preview: jest.fn(async () => ({ lineItems: [] })),
      submit: jest.fn(async () => ({
        id: 'sub-1',
        targetId: 't-1',
        orgId: 'org-1',
        periodStart: now,
        periodEnd: now,
        status: 'succeeded',
        attempts: 1,
        externalRef: null,
        totalCents: 500n,
        lineCount: 2,
        outputPreview: null,
        lastError: null,
        idempotencyKey: 'k1',
        createdAt: now,
        updatedAt: now,
        submittedAt: null,
      })),
    };
    const billingExports = {
      enqueueIfMissing: jest.fn(async () => ({ skipped: false, runId: 'run-1' })),
    };
    const close = jest.fn(async () => undefined);

    const providers = new Map<unknown, unknown>([
      [CreditGateService, gateSvc],
      [CreditReservationService, resSvc],
      [UsageService, usageSvc],
      [UsageAggregationService, usageAgg],
      [MeterEventsService, meterEvents],
      [MeterCapService, meterCaps],
      [OrganizationsService, orgsSvc],
      [OrgHierarchyService, hierarchySvc],
      [TenantCryptoService, cryptoSvc],
      [BillingTargetsService, billingTargets],
      [BillingExportService, billingExports],
    ]);

    const embedded = wrapEmbeddedContext({
      get: (token: unknown) => providers.get(token),
      close,
    } as unknown as INestApplicationContext);

    await embedded.credit.verdict('org-1');
    await embedded.credit.reserve('org-1', { amountCreditsMicro: '100', idempotencyKey: 'k1' });
    await embedded.credit.consume('org-1', { reservationId: 'r1', actualCreditsMicro: '50' });
    await embedded.credit.release('org-1', { reservationId: 'r1' });
    expect((await embedded.credit.extend('org-1', { reservationId: 'r1', ttlMs: 1000 })).expiresAt).toBe(now.toISOString());
    expect((await embedded.credit.acquireLease('org-1', { amountCreditsMicro: '100' })).expiresAt).toBe(now.toISOString());
    expect((await embedded.credit.renewLease('org-1', 'r1', { spentCreditsMicro: '10', nextAmountCreditsMicro: '100' })).settledStatus).toBe('consumed');

    const transport = embedded.asCreditGateTransport();
    expect(await transport.recordUsage!('org-1', {} as never)).toEqual({
      id: 'ev-1',
      costCents: '42',
      costUsd: null,
      balances: { year: '0' },
    });
    expect(await embedded.usage.recordBatch('org-1', [{} as never])).toHaveLength(1);
    await embedded.usage.breakdown('org-1', { from: 'a', to: 'b' });

    expect(await embedded.meters.recordBatch('org-1', [{} as never])).toHaveLength(1);
    await embedded.meters.checkCap('org-1', 'm1');

    expect((await embedded.organizations.create({ name: 'Acme' })).createdAt).toBe(now.toISOString());
    expect((await embedded.organizations.createChild('parent', { name: 'Child' })).id).toBe('org-1');
    expect((await embedded.organizations.reparent('org-1', null)).id).toBe('org-1');
    await embedded.organizations.getTree('org-1');
    await embedded.organizations.listDescendants('org-1');
    await embedded.organizations.rotateEncryptionKey('org-1');

    await embedded.billing.previewTarget('t-1', { orgId: 'org-1', periodStart: '2026-01-01', periodEnd: '2026-02-01' } as never);
    await embedded.billing.submitTarget('t-1', { orgId: 'org-1', periodStart: '2026-01-01', periodEnd: '2026-02-01' } as never);
    await embedded.billing.enqueueExport('org-1', now);
    await embedded.close();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
