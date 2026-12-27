import { BadRequestException } from '@nestjs/common';
import type { McpContext } from '@nestjs/mcp';
import {
  BillingModeENUM,
  CreditGrantSourceENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import type { WebhookDeliveriesService } from '../../alerts/services/webhook-deliveries.service.js';
import type { ApiKeyService } from '../../auth/services/api-key.service.js';
import type { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import type { CreditLedgerService } from '../../credit/services/credit-ledger.service.js';
import type { CreditPolicyService } from '../../credit-policy/services/credit-policy.service.js';
import type { PeriodCloseService } from '../../credit-policy/services/period-close.service.js';
import type { TenantCryptoService } from '../../crypto/tenant-crypto.service.js';
import type { OrgHierarchyService } from '../../organizations/services/org-hierarchy.service.js';
import type { OrganizationsService } from '../../organizations/services/organizations.service.js';
import type { CrossOrgCostSummaryService } from '../../usage/services/cross-org-cost-summary.service.js';
import type { UsageAggregationService } from '../../usage/services/usage-aggregation.service.js';
import type { AiSettingsService } from '../services/ai-settings.service.js';
import { McpOrgsOpsTools } from './mcp-orgs-ops.tools.js';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const ORG_ID = '01900000-0000-7000-8000-000000000301';
const KEY_ID = '01900000-0000-7000-8000-000000000302';
const DEL_ID = '01900000-0000-7000-8000-000000000303';

function fakeCtx(actorId = 'apiKey:admin-ops'): McpContext {
  return { request: { mcpPrincipal: { actorId } } } as unknown as McpContext;
}

function fakeOrg() {
  return {
    id: ORG_ID,
    name: 'Acme',
    emailRecipients: ['ops@acme.test'],
    billingExportDayOfMonth: 1,
    currency: 'USD',
    isActive: true,
    alertWebhookUrl: 'https://acme.test/alert',
    alertWebhookSecret: 'whsec_alert_secret_value',
    alertEventFilter: null,
    billingWebhookUrl: 'https://acme.test/billing',
    billingWebhookSecret: 'whsec_billing_secret_value',
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function fakePolicy() {
  return {
    orgId: ORG_ID,
    billingMode: BillingModeENUM.PREPAID,
    billingPeriod: 'MONTHLY',
    allotmentCredits: 1000n,
    overageCapCredits: null,
    rolloverPercent: 0,
    negotiatedOverageRateMicroCents: null,
    thresholdPercents: [80],
    dailyCutoffCredits: null,
    weeklyCutoffCredits: null,
    dailyWarningCredits: null,
    weeklyWarningCredits: null,
    metering: 'METERED',
    updatedAt: NOW,
  };
}

describe('McpOrgsOpsTools', () => {
  const orgs = { list: jest.fn(), get: jest.fn(), create: jest.fn(), update: jest.fn() };
  const apiKeys = {
    listByOrgId: jest.fn(),
    issue: jest.fn(),
    revoke: jest.fn(),
    listByScope: jest.fn(),
  };
  const policy = {
    getForOrg: jest.fn(),
    getLatestMeteringChange: jest.fn(),
    upsert: jest.fn(),
    setMetering: jest.fn(),
  };
  const periodClose = { changeTerms: jest.fn() };
  const grants = { listForOrg: jest.fn(), grant: jest.fn() };
  const ledger = { periodBalance: jest.fn() };
  const webhooks = { sendTestWebhook: jest.fn(), listForOrg: jest.fn(), replay: jest.fn() };

  let tools: McpOrgsOpsTools;

  beforeEach(() => {
    jest.clearAllMocks();
    tools = new McpOrgsOpsTools(
      orgs as unknown as OrganizationsService,
      apiKeys as unknown as ApiKeyService,
      policy as unknown as CreditPolicyService,
      periodClose as unknown as PeriodCloseService,
      grants as unknown as CreditGrantService,
      ledger as unknown as CreditLedgerService,
      webhooks as unknown as WebhookDeliveriesService,
    );
  });

  it('redacts webhook secrets on org read/write/webhooks tools', async () => {
    orgs.list.mockResolvedValue({ items: [fakeOrg()], nextCursor: null });
    orgs.get.mockResolvedValue(fakeOrg());
    orgs.create.mockResolvedValue(fakeOrg());
    orgs.update.mockResolvedValue(fakeOrg());

    const listed = await tools.listOrgs({});
    expect(listed.items[0]).not.toHaveProperty('alertWebhookSecret');
    expect(listed.items[0]).not.toHaveProperty('billingWebhookSecret');
    expect(listed.items[0]).toMatchObject({ alertWebhookConfigured: true, billingWebhookConfigured: true });

    expect(await tools.getOrg({ orgId: ORG_ID })).not.toHaveProperty('alertWebhookSecret');
    expect(await tools.createOrg({ name: 'Acme' })).not.toHaveProperty('billingWebhookSecret');
    expect(await tools.updateOrg({ orgId: ORG_ID, name: 'Acme 2' })).not.toHaveProperty('alertWebhookSecret');
    expect(await tools.getOrgWebhooks({ orgId: ORG_ID })).toMatchObject({
      alertWebhookConfigured: true,
      billingWebhookConfigured: true,
    });
    expect(await tools.updateOrgWebhooks({ orgId: ORG_ID, alertWebhookUrl: null })).not.toHaveProperty(
      'alertWebhookSecret',
    );
  });

  it('routes billing terms updates through periodClose.changeTerms and non-terms to policy.upsert', async () => {
    policy.getForOrg.mockResolvedValue(fakePolicy());
    policy.getLatestMeteringChange.mockResolvedValue(null);
    policy.upsert.mockResolvedValue(fakePolicy());
    periodClose.changeTerms.mockResolvedValue(fakePolicy());

    await tools.getCreditPolicy({ orgId: ORG_ID });
    await tools.updateCreditPolicy({ orgId: ORG_ID, thresholdPercents: [70, 90] });
    expect(policy.upsert).toHaveBeenCalledTimes(1);
    expect(periodClose.changeTerms).not.toHaveBeenCalled();

    await tools.updateCreditPolicy({ orgId: ORG_ID, allotmentCredits: '5000' });
    expect(periodClose.changeTerms).toHaveBeenCalledTimes(1);
  });

  it('supports dryRun and actor attribution for setOrgMetering and issueCreditGrant', async () => {
    policy.getForOrg.mockResolvedValue(fakePolicy());
    policy.setMetering.mockResolvedValue(true);
    ledger.periodBalance.mockResolvedValue({ grantedCredits: 100n });
    grants.listForOrg.mockResolvedValue({ items: [], nextCursor: null });
    grants.grant.mockResolvedValue({
      id: 'g-1',
      orgId: ORG_ID,
      source: CreditGrantSourceENUM.ADJUSTMENT,
      amountCredits: 250n,
      grantedAt: NOW,
      expiresAt: null,
      periodKey: '2026-12',
      idempotencyKey: 'idem-1',
      metadata: {},
      createdAt: NOW,
    });

    const meterDry = await tools.setOrgMetering(
      { orgId: ORG_ID, metered: false, reason: 'trial extension', dryRun: true },
      fakeCtx('actor:m1'),
    );
    expect(meterDry).toMatchObject({ dryRun: true, wouldChange: true, actorId: 'actor:m1' });
    expect(policy.setMetering).not.toHaveBeenCalled();

    await tools.setOrgMetering({ orgId: ORG_ID, metered: false, reason: 'trial extension' }, fakeCtx('actor:m1'));
    expect(policy.setMetering).toHaveBeenCalledWith(ORG_ID, false, 'trial extension', 'actor:m1');

    expect((await tools.listCreditGrants({ orgId: ORG_ID })).items).toEqual([]);
    const grantDry = await tools.issueCreditGrant(
      { orgId: ORG_ID, amountCredits: '250', idempotencyKey: 'idem-1', reason: 'comp', dryRun: true },
      fakeCtx('actor:g1'),
    );
    expect(grantDry).toMatchObject({
      dryRun: true,
      currentGrantedCredits: '100',
      projectedGrantedCredits: '350',
      actorId: 'actor:g1',
    });
    expect(grants.grant).not.toHaveBeenCalled();

    await tools.issueCreditGrant(
      { orgId: ORG_ID, amountCredits: '250', idempotencyKey: 'idem-1', reason: 'comp' },
      fakeCtx('actor:g1'),
    );
    expect(grants.grant).toHaveBeenCalledWith({
      orgId: ORG_ID,
      source: CreditGrantSourceENUM.ADJUSTMENT,
      amountCredits: 250n,
      idempotencyKey: 'idem-1',
      metadata: { kind: 'OPS_ADJUSTMENT', actorUserId: 'actor:g1', reason: 'comp' },
    });
  });

  it('redacts issueOrgApiKey plaintext by default and returns one-time plaintext only on opt-in', async () => {
    orgs.get.mockResolvedValue(fakeOrg());
    const rec = {
      id: KEY_ID,
      orgId: ORG_ID,
      name: 'svc-key',
      keyPrefix: 'tok_org_abc',
      scope: 'org',
      mcpRole: null,
      mcpScopes: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: NOW,
    };
    apiKeys.issue.mockResolvedValue({ plaintext: 'tok_org_abc_supersecret', record: rec });
    apiKeys.listByOrgId.mockResolvedValue([rec]);
    apiKeys.listByScope.mockResolvedValue({ items: [{ ...rec, scope: 'admin' }], nextCursor: null });
    apiKeys.revoke.mockResolvedValue(undefined);

    const redacted = await tools.issueOrgApiKey(
      { orgId: ORG_ID, name: 'svc-key', returnPlaintextKey: false },
      fakeCtx('actor:k1'),
    );
    expect(redacted).toMatchObject({ plaintext: '[REDACTED]', plaintextReturned: false });

    const shown = await tools.issueOrgApiKey(
      { orgId: ORG_ID, name: 'svc-key', returnPlaintextKey: true },
      fakeCtx('actor:k1'),
    );
    expect(shown).toMatchObject({ plaintext: 'tok_org_abc_supersecret', sensitive: true });

    expect((await tools.listOrgApiKeys({ orgId: ORG_ID })).items[0]).not.toHaveProperty('keyHash');
    expect((await tools.listAdminApiKeys({})).items[0].scope).toBe('ADMIN');
    await expect(tools.revokeOrgApiKey({ orgId: ORG_ID, keyId: KEY_ID })).resolves.toEqual({
      revoked: true,
      orgId: ORG_ID,
      keyId: KEY_ID,
    });
  });

  it('supports webhook test, delivery list, and replay validation', async () => {
    webhooks.sendTestWebhook.mockResolvedValue({ ok: true });
    webhooks.listForOrg.mockResolvedValue({ items: [], nextCursor: null });
    webhooks.replay.mockResolvedValue({
      id: DEL_ID,
      orgId: ORG_ID,
      eventType: 'webhook.test',
      status: 'DELIVERED',
      attemptCount: 2,
      httpStatus: 200,
      lastError: null,
      createdAt: NOW,
      deliveredAt: NOW,
    });

    await expect(tools.testOrgWebhook({ orgId: ORG_ID, message: 'ping' })).resolves.toEqual({ ok: true });
    expect((await tools.listWebhookDeliveries({ orgId: ORG_ID })).items).toEqual([]);
    await expect(tools.replayWebhookDelivery({ orgId: ORG_ID, deliveryId: '' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(tools.replayWebhookDelivery({ orgId: ORG_ID, deliveryId: DEL_ID })).resolves.toMatchObject({
      id: DEL_ID,
    });
  });

  it('rejects optional hierarchy/crypto/usage/ai tools cleanly when services are missing', async () => {
    await expect(tools.getOrgTree({ orgId: ORG_ID })).rejects.toBeInstanceOf(BadRequestException);
    await expect(tools.getOrgDescendants({ orgId: ORG_ID })).rejects.toBeInstanceOf(BadRequestException);
    await expect(tools.reparentOrg({ orgId: ORG_ID, newParentOrgId: null })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(tools.getOrgEncryptionKey({ orgId: ORG_ID })).rejects.toBeInstanceOf(BadRequestException);
    await expect(tools.rotateOrgEncryptionKey({ orgId: ORG_ID })).rejects.toBeInstanceOf(BadRequestException);
    await expect(tools.crossOrgCostSummary({})).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      tools.getOrgUsageRollups({ orgId: ORG_ID, from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      tools.getOrgUsageBreakdown({
        orgId: ORG_ID,
        from: '2026-12-01T00:00:00Z',
        to: '2026-12-02T00:00:00Z',
        by: 'MODEL',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(tools.getAiSettings()).rejects.toBeInstanceOf(BadRequestException);
  });

  it('handles hierarchy, tenant crypto metadata, usage analytics, and redacted AI settings tools', async () => {
    const hierarchy = {
      getTree: jest.fn().mockResolvedValue({ id: ORG_ID, children: [] }),
      listDescendants: jest.fn().mockResolvedValue([{ id: ORG_ID, relativeDepth: 0 }]),
      getAncestors: jest.fn().mockResolvedValue([]),
      reparent: jest.fn().mockResolvedValue({ ...fakeOrg(), parentOrgId: KEY_ID }),
    };
    const keyStatus = {
      orgId: ORG_ID,
      keyVersion: 2,
      kekId: 'kek-1',
      status: 'active',
      createdAt: NOW.toISOString(),
      rotatedAt: null,
    };
    const tenantCrypto = {
      getOrgKeyStatus: jest.fn().mockResolvedValue(keyStatus),
      rotateOrgKey: jest.fn().mockResolvedValue({ ...keyStatus, keyVersion: 3 }),
    };
    const usageAgg = {
      getDailyRollups: jest.fn().mockResolvedValue({ items: [], granularity: 'day' }),
      getBreakdownByDimension: jest.fn().mockResolvedValue({ items: [], by: 'MODEL' }),
    };
    const crossOrgCost = {
      build: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
    };
    const aiSettings = {
      getAdminSettingsDTO: jest.fn().mockResolvedValue({
        enabled: true,
        configured: true,
        source: 'db',
        provider: 'openai',
        model: 'gpt-4o',
        hasApiKey: true,
        baseUrl: null,
        mcpEnabled: true,
        encryptionKeyConfigured: true,
        updatedAt: NOW.toISOString(),
      }),
    };
    orgs.get.mockResolvedValue({ ...fakeOrg(), parentOrgId: null });

    const fullTools = new McpOrgsOpsTools(
      orgs as unknown as OrganizationsService,
      apiKeys as unknown as ApiKeyService,
      policy as unknown as CreditPolicyService,
      periodClose as unknown as PeriodCloseService,
      grants as unknown as CreditGrantService,
      ledger as unknown as CreditLedgerService,
      webhooks as unknown as WebhookDeliveriesService,
      hierarchy as unknown as OrgHierarchyService,
      tenantCrypto as unknown as TenantCryptoService,
      usageAgg as unknown as UsageAggregationService,
      crossOrgCost as unknown as CrossOrgCostSummaryService,
      aiSettings as unknown as AiSettingsService,
    );

    await expect(fullTools.getOrgTree({ orgId: ORG_ID })).resolves.toEqual({ id: ORG_ID, children: [] });
    await expect(fullTools.getOrgDescendants({ orgId: ORG_ID })).resolves.toEqual({
      items: [{ id: ORG_ID, relativeDepth: 0 }],
      nextCursor: null,
    });

    const reparentDry = await fullTools.reparentOrg({ orgId: ORG_ID, newParentOrgId: KEY_ID, dryRun: true });
    expect(reparentDry).toMatchObject({
      dryRun: true,
      currentParentOrgId: null,
      proposedParentOrgId: KEY_ID,
      currentAncestors: [],
    });
    expect(hierarchy.reparent).not.toHaveBeenCalled();

    const reparented = await fullTools.reparentOrg({ orgId: ORG_ID, newParentOrgId: KEY_ID });
    expect(reparented).not.toHaveProperty('alertWebhookSecret');
    expect(hierarchy.reparent).toHaveBeenCalledWith(ORG_ID, KEY_ID);

    await expect(fullTools.getOrgEncryptionKey({ orgId: ORG_ID })).resolves.toEqual(keyStatus);
    const rotateDry = await fullTools.rotateOrgEncryptionKey({ orgId: ORG_ID, dryRun: true });
    expect(rotateDry).toMatchObject({ dryRun: true, proposedKeyVersion: 3 });
    expect(tenantCrypto.rotateOrgKey).not.toHaveBeenCalled();

    await expect(fullTools.rotateOrgEncryptionKey({ orgId: ORG_ID })).resolves.toMatchObject({ keyVersion: 3 });

    await expect(fullTools.crossOrgCostSummary({ asOf: 'not-a-date' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(fullTools.crossOrgCostSummary({ asOf: '2026-12-01T00:00:00Z', limit: 10 })).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    expect(crossOrgCost.build).toHaveBeenCalledWith(new Date('2026-12-01T00:00:00Z'), 10, undefined);
    await fullTools.crossOrgCostSummary({});
    expect(crossOrgCost.build).toHaveBeenCalledTimes(2);

    await expect(
      fullTools.getOrgUsageRollups({ orgId: ORG_ID, from: '2026-12-05T00:00:00Z', to: '2026-12-01T00:00:00Z' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      fullTools.getOrgUsageRollups({ orgId: ORG_ID, from: '2026-12-01T00:00:00Z', to: '2026-12-05T00:00:00Z' }),
    ).resolves.toEqual({ items: [], granularity: 'day' });

    await expect(
      fullTools.getOrgUsageBreakdown({
        orgId: ORG_ID,
        from: '2026-12-05T00:00:00Z',
        to: '2026-12-01T00:00:00Z',
        by: 'VENDOR',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      fullTools.getOrgUsageBreakdown({
        orgId: ORG_ID,
        from: '2026-12-01T00:00:00Z',
        to: '2026-12-05T00:00:00Z',
        by: 'MODEL',
        includeDescendants: true,
        groupBy: 'cost_center',
      }),
    ).resolves.toEqual({ items: [], by: 'MODEL' });
    expect(usageAgg.getBreakdownByDimension).toHaveBeenCalledWith(
      ORG_ID,
      '2026-12-01T00:00:00Z',
      '2026-12-05T00:00:00Z',
      'MODEL',
      { includeDescendants: true, groupBy: 'cost_center' },
    );

    const settings = await fullTools.getAiSettings();
    expect(settings).toMatchObject({ hasApiKey: true, provider: 'openai' });
    expect(settings).not.toHaveProperty('apiKey');
  });
});
