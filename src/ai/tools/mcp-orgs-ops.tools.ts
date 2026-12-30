import { BadRequestException, Injectable, Optional, UseGuards, UseInterceptors } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import {
  BillingModeENUM,
  CreditBillingPeriodENUM,
  CreditGrantSourceENUM,
  OrgBillingModeENUM,
  OrgCreditPoolModeENUM,
  WebhookDeliveryStatusENUM,
  WebhookEventTypeENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import { z } from 'zod';
import { toWebhookDeliveryRowDTO, WebhookDeliveriesService } from '../../alerts/services/webhook-deliveries.service.js';
import type { ApiKey } from '../../auth/entities/api-key.entity.js';
import { ApiKeyService } from '../../auth/services/api-key.service.js';
import { toCreditGrantDTO } from '../../credit/dto/create-credit-grant.dto.js';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { CreditLedgerService } from '../../credit/services/credit-ledger.service.js';
import { toCreditPolicyDTO } from '../../credit-policy/shared/serializers.js';
import {
  BILLING_TERMS_FIELDS,
  CreditPolicyService,
  type UpsertCreditPolicyInput,
} from '../../credit-policy/services/credit-policy.service.js';
import { PeriodCloseService } from '../../credit-policy/services/period-close.service.js';
import { TenantCryptoService } from '../../crypto/tenant-crypto.service.js';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import { OrgHierarchyService } from '../../organizations/services/org-hierarchy.service.js';
import { OrganizationsService } from '../../organizations/services/organizations.service.js';
import { isAcceptableWebhookUrl, webhookUrlMessage } from '../../shared/webhook-url-policy.js';
import { CrossOrgCostSummaryService } from '../../usage/services/cross-org-cost-summary.service.js';
import { UsageAggregationService } from '../../usage/services/usage-aggregation.service.js';
import { AiToolAuditInterceptor } from '../interceptors/ai-tool-audit.interceptor.js';
import { McpScopes, type McpRequestLike } from '../mcp/mcp-auth.types.js';
import { markOneTimePlaintext } from '../mcp/mcp-output-sanitizer.js';
import { McpScopeGuard } from '../mcp/mcp-scope.guard.js';
import { AiSettingsService } from '../services/ai-settings.service.js';

function actorIdFromCtx(ctx: McpContext): string {
  const req = ctx.request as McpRequestLike | undefined;
  return req?.mcpPrincipal?.actorId ?? req?.apiKeyId ?? 'unknown';
}

function serializeOrganizationSafe(org: Organization) {
  const { alertWebhookSecret, alertWebhookSecretEnc, billingWebhookSecret, billingWebhookSecretEnc, ...rest } = org;
  return {
    ...rest,
    alertWebhookConfigured: Boolean(alertWebhookSecret || alertWebhookSecretEnc),
    billingWebhookConfigured: Boolean(billingWebhookSecret || billingWebhookSecretEnc),
  };
}

function serializeApiKeySafe(k: ApiKey) {
  return {
    id: k.id,
    orgId: k.orgId,
    name: k.name,
    keyPrefix: k.keyPrefix,
    scope: k.scope.toUpperCase() as 'ORG' | 'ADMIN',
    mcpRole: k.mcpRole ?? null,
    mcpScopes: k.mcpScopes ?? null,
    lastUsedAt: k.lastUsedAt ? k.lastUsedAt.toISOString() : null,
    revokedAt: k.revokedAt ? k.revokedAt.toISOString() : null,
    createdAt: k.createdAt.toISOString(),
  };
}

const ListOrgsSchema = z.object({
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
});

const OrgIdSchema = z.object({
  orgId: z.string().uuid(),
});

const CreateOrgSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().min(1).max(200),
  emailRecipients: z.array(z.string().email().max(254)).max(20).optional(),
  billingExportDayOfMonth: z.number().int().min(1).max(28).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  isActive: z.boolean().optional(),
  parentOrgId: z.string().uuid().nullable().optional(),
  billingMode: z.nativeEnum(OrgBillingModeENUM).optional(),
  creditPoolMode: z.nativeEnum(OrgCreditPoolModeENUM).optional(),
  erpEntityCode: z.string().max(128).nullable().optional(),
  costCenterCode: z.string().max(128).nullable().optional(),
  externalBillingId: z.string().max(128).nullable().optional(),
});

const UpdateOrgSchema = z.object({
  orgId: z.string().uuid(),
  name: z.string().min(1).max(200).optional(),
  emailRecipients: z.array(z.string().email().max(254)).max(20).optional(),
  billingExportDayOfMonth: z.number().int().min(1).max(28).optional(),
  isActive: z.boolean().optional(),
  billingMode: z.nativeEnum(OrgBillingModeENUM).optional(),
  creditPoolMode: z.nativeEnum(OrgCreditPoolModeENUM).optional(),
  erpEntityCode: z.string().max(128).nullable().optional(),
  costCenterCode: z.string().max(128).nullable().optional(),
  externalBillingId: z.string().max(128).nullable().optional(),
});

const ReparentOrgSchema = z.object({
  orgId: z.string().uuid(),
  newParentOrgId: z.string().uuid().nullable(),
  dryRun: z.boolean().optional(),
});

const RotateOrgKeySchema = z.object({
  orgId: z.string().uuid(),
  dryRun: z.boolean().optional(),
});

const CrossOrgCostSummarySchema = z.object({
  asOf: z.string().optional().describe('ISO-8601 snapshot timestamp (defaults to now)'),
  limit: z.number().int().min(1).max(500).optional(),
  cursor: z.string().optional(),
});

const OrgUsageRollupsSchema = z.object({
  orgId: z.string().uuid(),
  from: z.string().describe('ISO-8601 start (inclusive)'),
  to: z.string().describe('ISO-8601 end (exclusive)'),
});

const OrgUsageBreakdownSchema = z.object({
  orgId: z.string().uuid(),
  from: z.string().describe('ISO-8601 start (inclusive)'),
  to: z.string().describe('ISO-8601 end (exclusive)'),
  by: z.enum(['VENDOR', 'MODEL']),
  includeDescendants: z.boolean().optional(),
  groupBy: z.enum(['model', 'org', 'cost_center', 'erp_entity']).optional(),
});

const UpdateCreditPolicySchema = z.object({
  orgId: z.string().uuid(),
  billingMode: z.nativeEnum(BillingModeENUM).optional(),
  billingPeriod: z.nativeEnum(CreditBillingPeriodENUM).optional(),
  allotmentCredits: z.string().regex(/^\d+$/).optional(),
  overageCapCredits: z.string().regex(/^\d+$/).nullable().optional(),
  rolloverPercent: z.number().int().min(0).max(100).optional(),
  negotiatedOverageRateMicroCents: z.string().regex(/^\d+$/).nullable().optional(),
  thresholdPercents: z.array(z.number().int().min(1).max(99)).optional(),
  dailyCutoffCredits: z.string().regex(/^\d+$/).nullable().optional(),
  weeklyCutoffCredits: z.string().regex(/^\d+$/).nullable().optional(),
  dailyWarningCredits: z.string().regex(/^\d+$/).nullable().optional(),
  weeklyWarningCredits: z.string().regex(/^\d+$/).nullable().optional(),
});

const SetOrgMeteringSchema = z.object({
  orgId: z.string().uuid(),
  metered: z.boolean(),
  reason: z.string().min(1).max(500).describe('Mandatory audit justification'),
  dryRun: z.boolean().optional(),
});

const ListCreditGrantsSchema = z.object({
  orgId: z.string().uuid(),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
});

const IssueCreditGrantSchema = z.object({
  orgId: z.string().uuid(),
  amountCredits: z.string().regex(/^-?\d+$/).describe('Signed whole credits integer string (negative = clawback)'),
  idempotencyKey: z.string().min(1).max(200).describe('Required idempotency key to prevent duplicate grants'),
  reason: z.string().min(1).max(1000).describe('Required audit justification'),
  dryRun: z.boolean().optional(),
});

const IssueOrgApiKeySchema = z.object({
  orgId: z.string().uuid(),
  name: z.string().min(1).max(128),
  returnPlaintextKey: z.boolean().default(false).describe('Must be explicitly set true to receive the one-time plaintext key'),
});

const RevokeOrgApiKeySchema = z.object({
  orgId: z.string().uuid(),
  keyId: z.string().uuid(),
});

const ListAdminApiKeysSchema = z.object({
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
});

/** The rule of PUT /v1/admin/organizations/:orgId/webhooks. */
const webhookUrl = (field: string) => z.string().refine(isAcceptableWebhookUrl, { error: () => webhookUrlMessage(field) });

export const UpdateOrgWebhooksSchema = z.object({
  orgId: z.string().uuid(),
  alertWebhookUrl: webhookUrl('alertWebhookUrl').nullable().optional(),
  alertWebhookSecret: z.string().min(16).max(256).nullable().optional(),
  alertEventFilter: z.array(z.nativeEnum(WebhookEventTypeENUM)).max(32).nullable().optional(),
  billingWebhookUrl: webhookUrl('billingWebhookUrl').nullable().optional(),
  billingWebhookSecret: z.string().min(16).max(256).nullable().optional(),
  emailRecipients: z.array(z.string().email().max(254)).max(20).optional(),
  billingExportDayOfMonth: z.number().int().min(1).max(28).optional(),
});

const TestOrgWebhookSchema = z.object({
  orgId: z.string().uuid(),
  message: z.string().max(500).optional(),
});

const ListWebhookDeliveriesSchema = z.object({
  orgId: z.string().uuid(),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
  eventType: z.nativeEnum(WebhookEventTypeENUM).optional(),
  status: z.nativeEnum(WebhookDeliveryStatusENUM).optional(),
});

const ReplayWebhookDeliverySchema = z.object({
  orgId: z.string().uuid(),
  deliveryId: z.string().uuid(),
});

@Injectable()
@UseGuards(McpScopeGuard)
@UseInterceptors(AiToolAuditInterceptor)
export class McpOrgsOpsTools {
  constructor(
    private readonly orgs: OrganizationsService,
    private readonly apiKeys: ApiKeyService,
    private readonly policy: CreditPolicyService,
    private readonly periodClose: PeriodCloseService,
    private readonly grants: CreditGrantService,
    private readonly ledger: CreditLedgerService,
    private readonly webhooks: WebhookDeliveriesService,
    @Optional() private readonly hierarchy?: OrgHierarchyService,
    @Optional() private readonly tenantCrypto?: TenantCryptoService,
    @Optional() private readonly usageAgg?: UsageAggregationService,
    @Optional() private readonly crossOrgCost?: CrossOrgCostSummaryService,
    @Optional() private readonly aiSettings?: AiSettingsService,
  ) {}

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_orgs',
    description: 'List organizations (cursor-paginated, webhook secrets redacted).',
    inputSchema: ListOrgsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listOrgs(input: z.infer<typeof ListOrgsSchema>) {
    const { items, nextCursor } = await this.orgs.list({ limit: input.limit ?? 50, cursor: input.cursor });
    return { items: items.map(serializeOrganizationSafe), nextCursor };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_org',
    description: 'Fetch one organization by ID (webhook secrets redacted).',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getOrg(input: z.infer<typeof OrgIdSchema>) {
    return serializeOrganizationSafe(await this.orgs.get(input.orgId));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_create_org',
    description: 'Create a new organization.',
    inputSchema: CreateOrgSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async createOrg(input: z.infer<typeof CreateOrgSchema>) {
    return serializeOrganizationSafe(await this.orgs.create(input));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_update_org',
    description: 'Update organization metadata (name, emailRecipients, billingExportDayOfMonth, isActive).',
    inputSchema: UpdateOrgSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updateOrg(input: z.infer<typeof UpdateOrgSchema>) {
    const { orgId, ...dto } = input;
    return serializeOrganizationSafe(await this.orgs.update(orgId, dto));
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_credit_policy',
    description: 'Get the effective credit policy and latest metering change for an organization.',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getCreditPolicy(input: z.infer<typeof OrgIdSchema>) {
    const [policy, latestChange] = await Promise.all([
      this.policy.getForOrg(input.orgId),
      this.policy.getLatestMeteringChange(input.orgId),
    ]);
    return toCreditPolicyDTO(policy, new Date(), latestChange);
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_update_credit_policy',
    description: 'Partially update an organization credit policy (billing terms trigger period-close checks).',
    inputSchema: UpdateCreditPolicySchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updateCreditPolicy(input: z.infer<typeof UpdateCreditPolicySchema>) {
    const { orgId, ...dto } = input;
    const change: UpsertCreditPolicyInput = {
      ...(dto.billingMode !== undefined ? { billingMode: dto.billingMode } : {}),
      ...(dto.billingPeriod !== undefined ? { billingPeriod: dto.billingPeriod } : {}),
      ...(dto.allotmentCredits !== undefined ? { allotmentCredits: BigInt(dto.allotmentCredits) } : {}),
      ...(dto.overageCapCredits !== undefined
        ? { overageCapCredits: dto.overageCapCredits === null ? null : BigInt(dto.overageCapCredits) }
        : {}),
      ...(dto.rolloverPercent !== undefined ? { rolloverPercent: dto.rolloverPercent } : {}),
      ...(dto.negotiatedOverageRateMicroCents !== undefined
        ? {
            negotiatedOverageRateMicroCents:
              dto.negotiatedOverageRateMicroCents === null ? null : BigInt(dto.negotiatedOverageRateMicroCents),
          }
        : {}),
      ...(dto.thresholdPercents !== undefined ? { thresholdPercents: dto.thresholdPercents } : {}),
      ...(dto.dailyCutoffCredits !== undefined
        ? { dailyCutoffCredits: dto.dailyCutoffCredits === null ? null : BigInt(dto.dailyCutoffCredits) }
        : {}),
      ...(dto.weeklyCutoffCredits !== undefined
        ? { weeklyCutoffCredits: dto.weeklyCutoffCredits === null ? null : BigInt(dto.weeklyCutoffCredits) }
        : {}),
      ...(dto.dailyWarningCredits !== undefined
        ? { dailyWarningCredits: dto.dailyWarningCredits === null ? null : BigInt(dto.dailyWarningCredits) }
        : {}),
      ...(dto.weeklyWarningCredits !== undefined
        ? { weeklyWarningCredits: dto.weeklyWarningCredits === null ? null : BigInt(dto.weeklyWarningCredits) }
        : {}),
    };
    const touchesBillingTerms = BILLING_TERMS_FIELDS.some((field) => dto[field] !== undefined);
    const updated = touchesBillingTerms
      ? await this.periodClose.changeTerms(orgId, change)
      : await this.policy.upsert(orgId, change);
    return toCreditPolicyDTO(updated);
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_set_org_metering',
    description: 'Enable or lift credit metering for an organization. Requires reason and stamps actorId. Supports dryRun.',
    inputSchema: SetOrgMeteringSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async setOrgMetering(input: z.infer<typeof SetOrgMeteringSchema>, ctx: McpContext) {
    const actorId = actorIdFromCtx(ctx);
    if (input.dryRun) {
      const current = await this.policy.getForOrg(input.orgId);
      const currentMetered = current.metering === 'METERED';
      return {
        dryRun: true,
        orgId: input.orgId,
        currentMetering: current.metering,
        proposedMetered: input.metered,
        wouldChange: currentMetered !== input.metered,
        reason: input.reason,
        actorId,
      };
    }
    const changed = await this.policy.setMetering(input.orgId, input.metered, input.reason, actorId);
    return { orgId: input.orgId, metered: input.metered, changed, actorId };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_credit_grants',
    description: 'List credit grants and adjustments for an organization (newest first).',
    inputSchema: ListCreditGrantsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listCreditGrants(input: z.infer<typeof ListCreditGrantsSchema>) {
    const page = await this.grants.listForOrg(input.orgId, { limit: input.limit, cursor: input.cursor });
    return { items: page.items.map(toCreditGrantDTO), nextCursor: page.nextCursor };
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_issue_credit_grant',
    description: 'Issue an ops ADJUSTMENT credit grant or negative clawback. Requires idempotencyKey and reason. Supports dryRun.',
    inputSchema: IssueCreditGrantSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async issueCreditGrant(input: z.infer<typeof IssueCreditGrantSchema>, ctx: McpContext) {
    const actorId = actorIdFromCtx(ctx);
    const delta = BigInt(input.amountCredits);
    if (input.dryRun) {
      const bal = await this.ledger.periodBalance(input.orgId);
      const projectedGranted = bal.grantedCredits + delta;
      return {
        dryRun: true,
        orgId: input.orgId,
        source: CreditGrantSourceENUM.ADJUSTMENT,
        deltaCredits: delta.toString(),
        currentGrantedCredits: bal.grantedCredits.toString(),
        projectedGrantedCredits: projectedGranted.toString(),
        idempotencyKey: input.idempotencyKey,
        reason: input.reason,
        actorId,
      };
    }
    const grant = await this.grants.grant({
      orgId: input.orgId,
      source: CreditGrantSourceENUM.ADJUSTMENT,
      amountCredits: delta,
      idempotencyKey: input.idempotencyKey,
      metadata: { kind: 'OPS_ADJUSTMENT', actorUserId: actorId, reason: input.reason },
    });
    return toCreditGrantDTO(grant);
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_org_api_keys',
    description: 'List API keys for an organization (never returns plaintext or hashes).',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listOrgApiKeys(input: z.infer<typeof OrgIdSchema>) {
    await this.orgs.get(input.orgId);
    const rows = await this.apiKeys.listByOrgId(input.orgId);
    return { items: rows.map(serializeApiKeySafe), nextCursor: null };
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_issue_org_api_key',
    description: 'Issue an org-scoped API key. Plaintext is redacted unless returnPlaintextKey=true is explicitly passed.',
    inputSchema: IssueOrgApiKeySchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async issueOrgApiKey(input: z.infer<typeof IssueOrgApiKeySchema>, ctx: McpContext) {
    await this.orgs.get(input.orgId);
    const { plaintext, record } = await this.apiKeys.issue({
      scope: 'org',
      orgId: input.orgId,
      name: input.name,
      actorKeyId: actorIdFromCtx(ctx),
    });

    if (input.returnPlaintextKey) {
      return markOneTimePlaintext({
        id: record.id,
        orgId: input.orgId,
        name: record.name,
        keyPrefix: record.keyPrefix,
        plaintext,
        sensitive: true,
        warning: 'Store this API key securely now. It will never be returned again.',
      });
    }

    return {
      id: record.id,
      orgId: input.orgId,
      name: record.name,
      keyPrefix: record.keyPrefix,
      plaintext: '[REDACTED]',
      plaintextReturned: false,
    };
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_revoke_org_api_key',
    description: 'Revoke an org-scoped API key (idempotent).',
    inputSchema: RevokeOrgApiKeySchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  })
  async revokeOrgApiKey(input: z.infer<typeof RevokeOrgApiKeySchema>) {
    await this.apiKeys.revoke(input.keyId, input.orgId);
    return { revoked: true, orgId: input.orgId, keyId: input.keyId };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_admin_api_keys',
    description: 'List admin API keys including MCP RBAC role/scopes (never returns plaintext or hashes).',
    inputSchema: ListAdminApiKeysSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listAdminApiKeys(input: z.infer<typeof ListAdminApiKeysSchema>) {
    const { items, nextCursor } = await this.apiKeys.listByScope('admin', {
      limit: input.limit ?? 50,
      cursor: input.cursor,
    });
    return { items: items.map(serializeApiKeySafe), nextCursor };
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_org_webhooks',
    description: 'Get alert/billing webhook configuration for an organization (secrets redacted).',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getOrgWebhooks(input: z.infer<typeof OrgIdSchema>) {
    const org = await this.orgs.get(input.orgId);
    return {
      orgId: org.id,
      alertWebhookUrl: org.alertWebhookUrl,
      alertWebhookConfigured: Boolean(org.alertWebhookSecret || org.alertWebhookSecretEnc),
      alertEventFilter: org.alertEventFilter ?? null,
      billingWebhookUrl: org.billingWebhookUrl,
      billingWebhookConfigured: Boolean(org.billingWebhookSecret || org.billingWebhookSecretEnc),
      emailRecipients: org.emailRecipients,
      billingExportDayOfMonth: org.billingExportDayOfMonth,
    };
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_update_org_webhooks',
    description: 'Update alert/billing webhook URLs, secrets, filters, and recipients for an organization.',
    inputSchema: UpdateOrgWebhooksSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async updateOrgWebhooks(input: z.infer<typeof UpdateOrgWebhooksSchema>) {
    const { orgId, ...dto } = input;
    return serializeOrganizationSafe(await this.orgs.update(orgId, dto));
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_test_org_webhook',
    description: 'Send a signed webhook.test ping to the organization alertWebhookUrl.',
    inputSchema: TestOrgWebhookSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async testOrgWebhook(input: z.infer<typeof TestOrgWebhookSchema>) {
    return this.webhooks.sendTestWebhook(input.orgId, input.message);
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_list_webhook_deliveries',
    description: 'List alert webhook deliveries for an organization.',
    inputSchema: ListWebhookDeliveriesSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async listWebhookDeliveries(input: z.infer<typeof ListWebhookDeliveriesSchema>) {
    const { items, nextCursor } = await this.webhooks.listForOrg(input.orgId, {
      limit: input.limit,
      cursor: input.cursor,
      eventType: input.eventType,
      status: input.status,
    });
    return { items: items.map(toWebhookDeliveryRowDTO), nextCursor };
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_replay_webhook_delivery',
    description: 'Replay a previously logged webhook delivery with a fresh signature.',
    inputSchema: ReplayWebhookDeliverySchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async replayWebhookDelivery(input: z.infer<typeof ReplayWebhookDeliverySchema>) {
    if (!input.deliveryId) {
      throw new BadRequestException('deliveryId is required');
    }
    return toWebhookDeliveryRowDTO(await this.webhooks.replay(input.orgId, input.deliveryId));
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_org_tree',
    description: 'Get the nested organization hierarchy tree rooted at orgId.',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getOrgTree(input: z.infer<typeof OrgIdSchema>) {
    if (!this.hierarchy) throw new BadRequestException('Org hierarchy service is not enabled');
    return this.hierarchy.getTree(input.orgId);
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_org_descendants',
    description: 'List descendant organizations (including self) for orgId.',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getOrgDescendants(input: z.infer<typeof OrgIdSchema>) {
    if (!this.hierarchy) throw new BadRequestException('Org hierarchy service is not enabled');
    const items = await this.hierarchy.listDescendants(input.orgId);
    return { items, nextCursor: null };
  }

  @McpScopes('token:admin:write')
  @Tool({
    name: 'token_svc_reparent_org',
    description: 'Move an organization under a new parent (or null to promote to root). Supports dryRun.',
    inputSchema: ReparentOrgSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async reparentOrg(input: z.infer<typeof ReparentOrgSchema>) {
    if (!this.hierarchy) throw new BadRequestException('Org hierarchy service is not enabled');
    if (input.dryRun) {
      const [current, ancestors] = await Promise.all([
        this.orgs.get(input.orgId),
        this.hierarchy.getAncestors(input.orgId),
      ]);
      return {
        dryRun: true,
        orgId: input.orgId,
        currentParentOrgId: current.parentOrgId ?? null,
        proposedParentOrgId: input.newParentOrgId,
        currentAncestors: ancestors,
      };
    }
    return serializeOrganizationSafe(await this.hierarchy.reparent(input.orgId, input.newParentOrgId));
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_org_encryption_key',
    description: 'Get metadata status for an organization tenant encryption key (never returns key material).',
    inputSchema: OrgIdSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getOrgEncryptionKey(input: z.infer<typeof OrgIdSchema>) {
    if (!this.tenantCrypto) throw new BadRequestException('Tenant crypto service is not enabled');
    return this.tenantCrypto.getOrgKeyStatus(input.orgId);
  }

  @McpScopes('token:billing:admin')
  @Tool({
    name: 'token_svc_rotate_org_encryption_key',
    description: 'Rotate (re-wrap) an organization tenant DEK under the active KEK (metadata only). Supports dryRun.',
    inputSchema: RotateOrgKeySchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  async rotateOrgEncryptionKey(input: z.infer<typeof RotateOrgKeySchema>) {
    if (!this.tenantCrypto) throw new BadRequestException('Tenant crypto service is not enabled');
    if (input.dryRun) {
      const current = await this.tenantCrypto.getOrgKeyStatus(input.orgId);
      return {
        dryRun: true,
        orgId: input.orgId,
        currentStatus: current,
        proposedKeyVersion: current.keyVersion + 1,
      };
    }
    return this.tenantCrypto.rotateOrgKey(input.orgId);
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_cross_org_cost_summary',
    description: 'Get cross-organization 24h and 7d LLM spend snapshot (cursor-paginated).',
    inputSchema: CrossOrgCostSummarySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async crossOrgCostSummary(input: z.infer<typeof CrossOrgCostSummarySchema>) {
    if (!this.crossOrgCost) throw new BadRequestException('Cross-org cost summary service is not enabled');
    const asOfDate = input.asOf ? new Date(input.asOf) : new Date();
    if (Number.isNaN(asOfDate.getTime())) {
      throw new BadRequestException('asOf must be a valid ISO-8601 timestamp');
    }
    return this.crossOrgCost.build(asOfDate, input.limit, input.cursor);
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_org_usage_rollups',
    description: 'Get daily LLM usage rollups (cost, credits, event count) for an organization.',
    inputSchema: OrgUsageRollupsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getOrgUsageRollups(input: z.infer<typeof OrgUsageRollupsSchema>) {
    if (!this.usageAgg) throw new BadRequestException('Usage aggregation service is not enabled');
    const fromDate = new Date(input.from);
    const toDate = new Date(input.to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate >= toDate) {
      throw new BadRequestException('from and to must be valid ISO-8601 dates with from < to');
    }
    return this.usageAgg.getDailyRollups(input.orgId, input.from, input.to);
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_org_usage_breakdown',
    description: 'Get LLM usage breakdown by VENDOR or MODEL (optionally including descendants and grouping).',
    inputSchema: OrgUsageBreakdownSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getOrgUsageBreakdown(input: z.infer<typeof OrgUsageBreakdownSchema>) {
    if (!this.usageAgg) throw new BadRequestException('Usage aggregation service is not enabled');
    const fromDate = new Date(input.from);
    const toDate = new Date(input.to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate >= toDate) {
      throw new BadRequestException('from and to must be valid ISO-8601 dates with from < to');
    }
    return this.usageAgg.getBreakdownByDimension(input.orgId, input.from, input.to, input.by, {
      includeDescendants: input.includeDescendants,
      groupBy: input.groupBy,
    });
  }

  @McpScopes('token:admin:read')
  @Tool({
    name: 'token_svc_get_ai_settings',
    description: 'Get redacted AI/BYOK settings metadata (never exposes stored API keys).',
    annotations: { readOnlyHint: true, openWorldHint: false },
  })
  async getAiSettings() {
    if (!this.aiSettings) throw new BadRequestException('AI settings service is not enabled');
    return this.aiSettings.getAdminSettingsDTO();
  }
}
