/**
 * Unit tests for AdminOrganizationsController (token-svc-9).
 *
 * Priority: webhook-secret stripping contract — responses must NEVER include
 * alertWebhookSecret or billingWebhookSecret regardless of what OrganizationsService returns.
 *
 * Uses direct instantiation (no full NestJS DI context) to keep tests fast and
 * independent of the module's guard wiring.
 */

import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Response } from 'express';
import { AdminOrganizationsController } from './admin-organizations.controller.js';
import { OrgBillingModeENUM, OrgCreditPoolModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { Organization } from '../entities/organization.entity.js';
import type { Llm } from '../../catalog/entities/llm.entity.js';
import type { Model } from '../../catalog/entities/model.entity.js';
import type { UsageEvent } from '../../usage/entities/usage-event.entity.js';

const ORG_ID = '11111111-1111-1111-1111-111111111111';

// Serializer-drift fix (2026-07-11): serializeUsageEvent resolves its
// llm/model/currency display fields off e.model, e.model.llm, and
// e.organization — UsageService.listForOrg eager-loads all three via
// leftJoinAndSelect, so these fixtures carry them too.
function makeUsageEventLlm(overrides: Partial<Llm> = {}): Llm {
  return {
    id: 'llm-uuid-anthropic',
    slug: 'anthropic',
    displayName: 'Anthropic',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeUsageEventModel(overrides: Partial<Model> = {}): Model {
  return {
    id: 'model-uuid-anthropic-claude',
    llmId: 'llm-uuid-anthropic',
    slug: 'claude-sonnet-4-6',
    displayName: 'Claude Sonnet 4.6',
    isActive: true,
    retiredAt: null,
    maxContextTokens: 200_000,
    supportsToolCalling: true,
    supportsStructuredOutput: true,
    supportsStreaming: true,
    supportsVision: true,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    llm: makeUsageEventLlm(),
    ...overrides,
  };
}

function makeUsageEventOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    id: ORG_ID,
    name: 'Test Org',
    emailRecipients: [],
    alertWebhookUrl: null,
    alertWebhookSecret: null,
    alertWebhookSecretEnc: null,
    alertEventFilter: null,
    billingWebhookUrl: null,
    billingWebhookSecret: null,
    billingWebhookSecretEnc: null,
    billingExportDayOfMonth: 1,
    currency: 'USD',
    isActive: true,
    parentOrgId: null,
    rootOrgId: ORG_ID,
    depth: 0,
    billingMode: OrgBillingModeENUM.INDEPENDENT,
    billingOrgId: ORG_ID,
    creditPoolMode: OrgCreditPoolModeENUM.ISOLATED,
    creditPoolOrgId: ORG_ID,
    erpEntityCode: null,
    costCenterCode: null,
    externalBillingId: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeUsageEvent(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return {
    id: 'evt-1',
    orgId: ORG_ID,
    billingOrgId: ORG_ID,
    occurredAt: new Date('2026-06-10T00:00:00.000Z'),
    admittedAt: null,
    costMicroCents: null,
    name: 'flow-run:v1',
    description: null,
    modelId: 'model-uuid-anthropic-claude',
    modelPriceId: 'price-uuid-1',
    uncataloguedLlm: null,
    uncataloguedModel: null,
    billingExportRunId: null,
    model: makeUsageEventModel(),
    organization: makeUsageEventOrg(),
    inputTokens: 100n,
    outputTokens: 50n,
    cacheWriteTokens: 0n,
    cacheReadTokens: 0n,
    costCents: 10n,
    idempotencyKey: null,
    metadata: null,
    creditsChargedMicro: 0n,
    creditRateCardId: null,
    billable: true,
    waivedReason: null,
    createdAt: new Date('2026-06-10T00:00:00.000Z'),
    ...overrides,
  };
}

function makeRes(): { res: Response; setHeader: jest.Mock; write: jest.Mock; end: jest.Mock } {
  const setHeader = jest.fn();
  const write = jest.fn().mockReturnValue(true);
  const end = jest.fn();
  const res = { setHeader, write, once: jest.fn(), destroyed: false, end } as unknown as Response;
  return { res, setHeader, write, end };
}

function makeOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    id: ORG_ID,
    name: 'Test Org',
    isActive: true,
    billingExportDayOfMonth: 1,
    alertWebhookUrl: null,
    alertWebhookSecret: 'alert-secret-value',
    billingWebhookUrl: null,
    billingWebhookSecret: 'billing-secret-value',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as Organization;
}

function makeController(orgOverride?: Partial<Organization>) {
  const org = makeOrg(orgOverride);
  const orgSvc = {
    get: jest.fn().mockResolvedValue(org),
    list: jest.fn().mockResolvedValue({ items: [org], nextCursor: null }),
    create: jest.fn().mockResolvedValue(org),
    update: jest.fn().mockResolvedValue(org),
    updateWebhooks: jest.fn().mockResolvedValue(org),
    upsertBudgetConfig: jest.fn(),
    getBudgetConfig: jest.fn(),
    remove: jest.fn().mockResolvedValue(undefined),
  };
  const keySvc = {
    listByOrgId: jest.fn().mockResolvedValue([]),
    issue: jest.fn().mockResolvedValue({ plaintext: 'tok_org_abc', record: { id: 'k1', name: 'n', keyPrefix: 'pre', scope: 'org', lastUsedAt: null, revokedAt: null, createdAt: new Date() } }),
    revoke: jest.fn().mockResolvedValue(undefined),
  };
  const usageSvc = { record: jest.fn(), listForOrg: jest.fn() };
  const csvSvc = { lines: jest.fn() };

  const ctrl = new AdminOrganizationsController(orgSvc as never, keySvc as never, usageSvc as never, csvSvc as never);
  return { ctrl, orgSvc, csvSvc, usageSvc };
}

describe('AdminOrganizationsController — webhook-secret stripping (token-svc-9)', () => {
  it('GET /:id — never returns alertWebhookSecret', async () => {
    const { ctrl } = makeController();
    const result = await ctrl.get(ORG_ID);
    expect(result).not.toHaveProperty('alertWebhookSecret');
  });

  it('GET /:id — never returns billingWebhookSecret', async () => {
    const { ctrl } = makeController();
    const result = await ctrl.get(ORG_ID);
    expect(result).not.toHaveProperty('billingWebhookSecret');
  });

  it('GET /:id — returns all non-secret org fields', async () => {
    const { ctrl } = makeController({ name: 'My Org' });
    const result = (await ctrl.get(ORG_ID)) as Record<string, unknown>;
    expect(result['id']).toBe(ORG_ID);
    expect(result['name']).toBe('My Org');
    expect(result['isActive']).toBe(true);
  });

  it('GET / (list) — no org in list has alertWebhookSecret or billingWebhookSecret', async () => {
    const { ctrl, orgSvc } = makeController();
    orgSvc.list.mockResolvedValue({ items: [makeOrg(), makeOrg({ id: '22222222-2222-2222-2222-222222222222' })], nextCursor: null });
    const response = (await ctrl.list()) as { items: Array<Record<string, unknown>> };
    for (const r of response.items) {
      expect(r).not.toHaveProperty('alertWebhookSecret');
      expect(r).not.toHaveProperty('billingWebhookSecret');
    }
  });

  it.each([
    ['both', 'alert-secret-value', 'billing-secret-value', true, true],
    ['one', null, 'billing-secret-value', false, true],
    ['none', null, null, false, false],
    ['an emptied one', '', null, false, false],
  ])('says whether secrets are stored: %s', async (_name, alertWebhookSecret, billingWebhookSecret, alertWebhookConfigured, billingWebhookConfigured) => {
    const { ctrl, orgSvc } = makeController();
    const org = { ...(await orgSvc.get(ORG_ID)), alertWebhookSecret, billingWebhookSecret } as never;
    orgSvc.get.mockResolvedValue(org);
    orgSvc.update.mockResolvedValue(org);
    const flags = { alertWebhookConfigured, billingWebhookConfigured };
    expect(await ctrl.get(ORG_ID)).toMatchObject(flags);
    expect(await ctrl.updateWebhooks(ORG_ID, {})).toMatchObject(flags);
  });

  it('POST / — create response never includes secrets', async () => {
    const { ctrl } = makeController();
    const result = await ctrl.create({ name: 'New Org', billingExportDayOfMonth: 1 });
    expect(result).not.toHaveProperty('alertWebhookSecret');
    expect(result).not.toHaveProperty('billingWebhookSecret');
  });

  it('PATCH /:id — update response never includes secrets', async () => {
    const { ctrl } = makeController();
    const result = await ctrl.update(ORG_ID, { name: 'Updated' });
    expect(result).not.toHaveProperty('alertWebhookSecret');
    expect(result).not.toHaveProperty('billingWebhookSecret');
  });
});

describe('AdminOrganizationsController — GET :id/usage.csv', () => {
  const FROM = '2026-06-01T00:00:00.000Z';
  const TO = '2026-06-30T00:00:00.000Z';

  it('404s and never streams when the org does not exist', async () => {
    const { ctrl, orgSvc, csvSvc } = makeController();
    orgSvc.get.mockRejectedValue(new NotFoundException());
    const { res } = makeRes();
    await expect(ctrl.downloadUsageCsv(ORG_ID, FROM, TO, res)).rejects.toBeInstanceOf(NotFoundException);
    expect(csvSvc.lines).not.toHaveBeenCalled();
  });

  it('rejects a non-ISO-8601 from', async () => {
    const { ctrl, csvSvc } = makeController();
    const { res } = makeRes();
    await expect(ctrl.downloadUsageCsv(ORG_ID, 'not-a-date', TO, res)).rejects.toBeInstanceOf(BadRequestException);
    expect(csvSvc.lines).not.toHaveBeenCalled();
  });

  it('rejects a non-ISO-8601 to', async () => {
    const { ctrl, csvSvc } = makeController();
    const { res } = makeRes();
    await expect(ctrl.downloadUsageCsv(ORG_ID, FROM, 'not-a-date', res)).rejects.toBeInstanceOf(BadRequestException);
    expect(csvSvc.lines).not.toHaveBeenCalled();
  });

  it('rejects from >= to (strict, unlike the paginated JSON route)', async () => {
    const { ctrl, csvSvc } = makeController();
    const { res } = makeRes();
    await expect(ctrl.downloadUsageCsv(ORG_ID, TO, FROM, res)).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.downloadUsageCsv(ORG_ID, FROM, FROM, res)).rejects.toBeInstanceOf(BadRequestException);
    expect(csvSvc.lines).not.toHaveBeenCalled();
  });

  it('rejects a missing from/to (both are required, unlike :id/usage)', async () => {
    const { ctrl, csvSvc } = makeController();
    const { res } = makeRes();
    await expect(ctrl.downloadUsageCsv(ORG_ID, undefined as unknown as string, TO, res)).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.downloadUsageCsv(ORG_ID, FROM, undefined as unknown as string, res)).rejects.toBeInstanceOf(BadRequestException);
    expect(csvSvc.lines).not.toHaveBeenCalled();
  });

  it('streams the billing-vetted CsvStreamService header/rows unchanged and sets CSV headers', async () => {
    const { ctrl, csvSvc } = makeController();
    // eslint-disable-next-line @typescript-eslint/require-await
    csvSvc.lines.mockImplementation(async function* () {
      yield 'id,occurred_at,name,description,llm_slug,model_slug,input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,cost_cents\n';
      yield 'e1,2026-06-10T00:00:00.000Z,evt,,anthropic,claude-sonnet-4-6,10,20,0,0,5\n';
    });
    const { res, write, end, setHeader } = makeRes();
    await ctrl.downloadUsageCsv(ORG_ID, FROM, TO, res);

    // SEC-B-01c: defaults maskTierServed to false (platform-admin fidelity)
    // when the query param is absent — see the dedicated block below for the
    // opt-in passthrough.
    expect(csvSvc.lines).toHaveBeenCalledWith(ORG_ID, new Date(FROM), new Date(TO));
    expect(setHeader).toHaveBeenCalledWith('content-type', 'text/csv; charset=utf-8');
    expect(setHeader).toHaveBeenCalledWith('content-disposition', `attachment; filename="usage-${ORG_ID}-${FROM}-${TO}.csv"`);
    expect(write).toHaveBeenCalledWith('id,occurred_at,name,description,llm_slug,model_slug,input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,cost_cents\n');
    expect(write).toHaveBeenCalledWith('e1,2026-06-10T00:00:00.000Z,evt,,anthropic,claude-sonnet-4-6,10,20,0,0,5\n');
    expect(end).toHaveBeenCalledTimes(1);
  });
});

describe('AdminOrganizationsController — GET :id/webhooks', () => {
  it('returns webhook config without exposing secrets', async () => {
    const { ctrl } = makeController({
      alertWebhookUrl: 'https://hooks.example.com/alerts',
      alertWebhookSecret: 'secret-a',
      billingWebhookUrl: null,
      billingWebhookSecret: null,
      emailRecipients: ['ops@example.com'],
      billingExportDayOfMonth: 5,
    });
    const out = await ctrl.getWebhooks(ORG_ID);
    expect(out).toEqual({
      orgId: ORG_ID,
      alertWebhookUrl: 'https://hooks.example.com/alerts',
      alertWebhookConfigured: true,
      alertEventFilter: null,
      billingWebhookUrl: null,
      billingWebhookConfigured: false,
      emailRecipients: ['ops@example.com'],
      billingExportDayOfMonth: 5,
    });
    expect(out).not.toHaveProperty('alertWebhookSecret');
    expect(out).not.toHaveProperty('billingWebhookSecret');
  });
});

describe('AdminOrganizationsController — GET :id/usage — display fields', () => {
  it('returns llm/model slug and org currency', async () => {
    const { ctrl, usageSvc } = makeController();
    usageSvc.listForOrg.mockResolvedValue({ items: [makeUsageEvent()], nextCursor: null });
    const result = (await ctrl.listUsage(ORG_ID)) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]['llm']).toBe('anthropic');
    expect(result.items[0]['model']).toBe('claude-sonnet-4-6');
    expect(result.items[0]['currency']).toBe('USD');
  });

  it('reflects a non-USD org currency', async () => {
    const { ctrl, usageSvc } = makeController();
    usageSvc.listForOrg.mockResolvedValue({ items: [makeUsageEvent({ organization: makeUsageEventOrg({ currency: 'EUR' }) })], nextCursor: null });
    const result = (await ctrl.listUsage(ORG_ID)) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]['currency']).toBe('EUR');
  });
});
