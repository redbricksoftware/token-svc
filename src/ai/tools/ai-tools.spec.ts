import { UnauthorizedException } from '@nestjs/common';
import { CreditGrantSourceENUM, CreditRateCardStatusENUM, WebhookDeliveryStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import { AdminAiTools } from './admin-ai.tools.js';
import { AdminMetersBillingAiTools } from './admin-meters-billing-ai.tools.js';
import { OrgAiTools } from './org-ai.tools.js';
import { OrgMetersAiTools } from './org-meters-ai.tools.js';

describe('AI/MCP tool suites', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const orgCtx = { user: { scope: 'org', orgId: 'org-1' }, request: { orgId: 'org-1' } } as never;
  const adminCtx = { user: { scope: 'admin', apiKeyId: 'ak-1' }, request: { apiKeyId: 'ak-1' } } as never;
  const emptyCtx = { request: {} } as never;

  it('OrgAiTools covers all read-only org tools and fails closed without orgId', async () => {
    const ledger = {
      periodBalance: jest.fn().mockResolvedValue({
        periodStart: now,
        periodEnd: now,
        metering: 'METERED',
        allotmentCredits: 100n,
        grantedCredits: 100n,
        spentMicro: 5_000_000n,
        heldMicro: 1_000_000n,
      }),
    };
    const creditPolicy = {
      getForOrg: jest.fn().mockResolvedValue({ billingMode: 'PREPAID', billingPeriod: 'MONTHLY', overageCapCredits: null }),
    };
    const reservationsRepo = {
      find: jest.fn().mockResolvedValue([
        { id: 'r1', amountCreditsMicro: 1_000_000n, status: 'held', periodStart: now, expiresAt: now, createdAt: now },
      ]),
    };
    const usageAgg = {
      getDailyRollups: jest.fn().mockResolvedValue({
        from: 'a',
        to: 'b',
        granularity: 'day',
        items: [{ day: '2026-01-01', totalCostCents: '100', totalCreditsMicro: '1000000', eventCount: '1', unknownCostEventCount: '0' }],
      }),
      getBreakdownByDimension: jest.fn().mockResolvedValue({
        from: 'a',
        to: 'b',
        by: 'MODEL',
        items: [{ key: 'gpt-4o', totalCostCents: '100', totalCreditsMicro: '1000000', eventCount: '1', unknownCostEventCount: '0' }],
      }),
    };
    const rateCards = {
      list: jest.fn().mockResolvedValue([
        { id: 'rc1', slug: 'std', version: '1', llmSlug: 'openai', modelSlug: 'gpt-4o', publishedAt: now },
      ]),
    };
    const catalog = {
      listModels: jest.fn().mockResolvedValue({
        items: [
          {
            id: 'm1',
            slug: 'gpt-4o',
            displayName: 'GPT-4o',
            isActive: true,
            currentPrice: {
              inputMicroCentsPerToken: 100n,
              outputMicroCentsPerToken: 200n,
              cacheReadMicroCentsPerToken: 50n,
              cacheWriteMicroCentsPerToken: 75n,
            },
          },
          { id: 'm2', slug: 'unpriced', displayName: 'Unpriced', isActive: true, currentPrice: null },
        ],
      }),
    };
    const estimator = {
      estimate: jest.fn().mockResolvedValueOnce({ modelKnown: true, estimatedCreditsMicro: 1_000_000n }).mockResolvedValueOnce({ modelKnown: false, estimatedCreditsMicro: null }),
    };

    const tools = new OrgAiTools(ledger as never, creditPolicy as never, reservationsRepo as never, usageAgg as never, rateCards as never, catalog as never, estimator as never);

    await expect(tools.getCreditBalance({}, emptyCtx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect((await tools.getCreditBalance({}, orgCtx)).orgId).toBe('org-1');
    expect((await tools.listActiveReservations({}, orgCtx)).count).toBe(1);
    expect((await tools.getUsageRollups({ from: 'a', to: 'b' }, orgCtx)).items).toHaveLength(1);
    expect((await tools.getUsageBreakdown({ from: 'a', to: 'b', by: 'MODEL' }, orgCtx)).items).toHaveLength(1);
    expect((await tools.listActiveRateCards({}, orgCtx)).catalogModels).toHaveLength(2);
    expect((await tools.estimateCost({ llm: 'openai', model: 'gpt-4o', inputTokens: '10', outputTokens: '5', cacheReadTokens: '0', cacheWriteTokens: '0' }, orgCtx)).estimatedCredits).toBeTruthy();
    expect((await tools.estimateCost({ llm: 'openai', model: 'unknown', inputTokens: '0', outputTokens: '0', cacheReadTokens: '0', cacheWriteTokens: '0' }, orgCtx)).estimatedCredits).toBeNull();
  });

  it('OrgMetersAiTools lists events and caps pinned to caller org', async () => {
    const meterEvents = {
      listForOrg: jest.fn().mockResolvedValue({
        items: [{ id: 'e1', meterId: 'm1', meter: { slug: 'seats' }, quantityMicro: 2_000_000n, occurredAt: now, billable: true, waivedReason: null, dimensions: null }],
        nextCursor: null,
      }),
    };
    const meterCaps = {
      listForOrg: jest.fn().mockResolvedValue([
        { id: 'c1', meterSlug: 'seats', window: 'MONTH', dimensionKey: null, dimensionValue: null, softCapMicro: 10_000_000n, hardCapMicro: null, thresholdPercents: [80], enforceHardCap: false, isActive: true },
      ]),
    };

    const tools = new OrgMetersAiTools(meterEvents as never, meterCaps as never);
    await expect(tools.listMeterEvents({}, emptyCtx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect((await tools.listMeterEvents({ meterSlug: 'seats' }, orgCtx)).count).toBe(1);
    expect((await tools.listMeterCaps({}, orgCtx)).count).toBe(1);
  });

  it('AdminAiTools covers read-only diagnostics and dry-run proposals', async () => {
    const crossOrgCost = { build: jest.fn().mockResolvedValue({ items: [] }) };
    const orgs = { get: jest.fn().mockResolvedValue({ id: 'o1', name: 'Acme', createdAt: now }) };
    const ledger = {
      periodBalance: jest.fn().mockResolvedValue({
        periodStart: now,
        periodEnd: now,
        metering: 'METERED',
        allotmentCredits: 100n,
        grantedCredits: 100n,
        spentMicro: 0n,
        heldMicro: 0n,
      }),
    };
    const grants = {
      listForOrg: jest.fn().mockResolvedValue({
        items: [{ id: 'g1', source: CreditGrantSourceENUM.TOP_UP, amountCredits: 100n, periodKey: null, expiresAt: null, createdAt: now }],
      }),
    };
    const creditRecon = {
      reconcile: jest.fn().mockResolvedValue({
        from: 'a',
        to: 'b',
        creditValueMicroCents: 1000n,
        items: [{ key: 'gpt-4o', eventCount: '1', totalCreditsMicro: '1000000', revenueMicroCents: '1000', costMicroCents: '800', realizedMarginBps: 12500 }],
      }),
    };
    const rateCards = {
      getById: jest.fn().mockResolvedValue({ id: 'rc1', slug: 'std', version: '1', status: CreditRateCardStatusENUM.DRAFT, revision: 1 }),
      marginReadout: jest.fn().mockResolvedValue({ blendedMarginBps: 15000, admissible: true }),
    };
    const webhooks = {
      listForOrg: jest.fn().mockResolvedValue({
        items: [{ id: 'd1', eventType: 'TEST', url: 'https://x', status: WebhookDeliveryStatusENUM.FAILED, httpStatus: 500, attempts: 3, errorMessage: 'err', createdAt: now }],
      }),
    };
    const integrity = { run: jest.fn().mockResolvedValue({ sampled: 1, drifts: 0 }) };
    const proposals = { createProposal: jest.fn().mockResolvedValue({ id: 'p1', status: 'pending_confirmation' }) };

    const tools = new AdminAiTools(crossOrgCost as never, orgs as never, ledger as never, grants as never, creditRecon as never, rateCards as never, webhooks as never, integrity as never, proposals as never);

    expect(await tools.crossOrgCostSummary({})).toEqual({ items: [] });
    expect((await tools.orgDeepDive({ orgId: 'o1' })).organization.name).toBe('Acme');
    expect(await tools.creditRateCardMargin({ rateCardId: 'rc1' })).toEqual({ blendedMarginBps: 15000, admissible: true });
    expect((await tools.failedWebhookDeliveries({ orgId: 'o1' })).count).toBe(1);
    expect(await tools.runIntegrityCheck()).toEqual({ sampled: 1, drifts: 0 });

    await expect(tools.proposeCreditGrant({ orgId: 'o1', source: CreditGrantSourceENUM.PROMO, amountCredits: '50', reason: 'bonus' }, emptyCtx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect((await tools.proposeCreditGrant({ orgId: 'o1', source: CreditGrantSourceENUM.PROMO, amountCredits: '50', reason: 'bonus' }, adminCtx)).status).toBe('pending_confirmation');
    expect((await tools.proposeRateCardPublish({ rateCardId: 'rc1', expectedRevision: 1 }, adminCtx)).status).toBe('pending_confirmation');
    expect((await tools.proposeRateCardRetire({ rateCardId: 'rc1' }, adminCtx)).status).toBe('pending_confirmation');
  });

  it('AdminMetersBillingAiTools registers external handlers and covers all read/proposal tools', async () => {
    const meters = {
      simulateRateCard: jest.fn().mockResolvedValue({ totalMicroCents: '1000', creditsMicro: '500' }),
      getRateCardById: jest.fn().mockResolvedValue({ id: 'mrc1', orgId: 'o1', status: 'DRAFT' }),
      publishRateCard: jest.fn().mockResolvedValue({}),
      retireRateCard: jest.fn().mockResolvedValue({}),
    };
    const meterEvents = { voidEvent: jest.fn().mockResolvedValue({}) };
    const meterCaps = {
      listForOrg: jest.fn().mockResolvedValue([
        { id: 'c1', meterSlug: 'seats', window: 'MONTH', softCapMicro: 1_000_000n, hardCapMicro: null, enforceHardCap: false, isActive: true },
      ]),
      update: jest.fn().mockResolvedValue({}),
    };
    const billingTargets = {
      preview: jest.fn().mockResolvedValue({ targetId: 't1', type: 'CSV_TEMPLATE', contentType: 'text/csv', lineCount: 1, totalCents: '100', output: 'csv' }),
      listSubmissions: jest.fn().mockResolvedValue({
        items: [{ id: 's1', targetId: 't1', orgId: 'o1', periodStart: now, periodEnd: now, attempts: 2, totalCents: 100n, lastError: 'err', createdAt: now }],
      }),
      replaySubmission: jest.fn().mockResolvedValue({}),
    };
    let registered: Record<string, (...args: unknown[]) => unknown> = {};
    const proposals = {
      registerExternalHandlers: jest.fn((h) => { registered = h; }),
      createProposal: jest.fn().mockResolvedValue({ id: 'p1', status: 'pending_confirmation' }),
    };

    const tools = new AdminMetersBillingAiTools(meters as never, meterEvents as never, meterCaps as never, billingTargets as never, proposals as never);
    tools.onModuleInit();
    await registered.updateMeterCap('o1', 'c1', {});
    await registered.voidMeterEvent('o1', 'e1', 'dup');
    await registered.replayBillingSubmission('s1');
    await registered.publishMeterRateCard('mrc1');
    await registered.retireMeterRateCard('mrc1');

    expect((await tools.simulateMeterRateCard({ rateCardId: 'mrc1', quantity: '10' })).total).toBeTruthy();
    expect((await tools.previewBillingTarget({ targetId: 't1', orgId: 'o1', from: 'a', to: 'b' })).outputPreview).toBe('csv');
    expect((await tools.listFailedSubmissions({})).count).toBe(1);

    await expect(tools.proposeMeterCapUpdate({ orgId: 'o1', capId: 'c1' }, emptyCtx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect((await tools.proposeMeterCapUpdate({ orgId: 'o1', capId: 'c1', softCap: '5' }, adminCtx)).status).toBe('pending_confirmation');
    expect((await tools.proposeMeterEventVoid({ orgId: 'o1', eventId: 'e1', reason: 'dup' }, adminCtx)).status).toBe('pending_confirmation');
    expect((await tools.proposeBillingReplay({ submissionId: 's1' }, adminCtx)).status).toBe('pending_confirmation');
    expect((await tools.proposeMeterRateCardPublish({ rateCardId: 'mrc1' }, adminCtx)).status).toBe('pending_confirmation');
    expect((await tools.proposeMeterRateCardRetire({ rateCardId: 'mrc1' }, adminCtx)).status).toBe('pending_confirmation');
  });
});
