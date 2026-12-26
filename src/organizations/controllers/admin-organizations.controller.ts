import { BadRequestException, Body, Controller, Delete, Get, Header, Param, ParseUUIDPipe, Patch, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { PermissionGuard } from '../../auth/guards/permission.guard.js';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { ApiKeyService } from '../../auth/services/api-key.service.js';
import { Optional } from '@nestjs/common';
import { CreateOrgDto } from '../dto/create-org.dto.js';
import { ReparentOrgDto } from '../dto/reparent-org.dto.js';
import { UpdateOrgDto } from '../dto/update-org.dto.js';
import { IssueKeyDto } from '../dto/issue-key.dto.js';
import { UpdateWebhooksDto } from '../dto/update-webhooks.dto.js';
import { ApiKey } from '../../auth/entities/api-key.entity.js';
import { Organization } from '../entities/organization.entity.js';
import { OrganizationsService } from '../services/organizations.service.js';
import { OrgHierarchyService } from '../services/org-hierarchy.service.js';
import { UsageService } from '../../usage/services/usage.service.js';
import { serializeUsageEvent } from '../../usage/serialize.js';
import { CsvStreamService } from '../../billing-export/services/csv-stream.service.js';
import { resolveCsvIdleTimeoutMs, streamCsvLines } from '../../shared/csv-http-stream.js';

// TOKSVC-PERF-014: mirrors AdminApiKeysController's page-size bounds.
const MAX_ORG_PAGE_SIZE = 200;
const DEFAULT_ORG_PAGE_SIZE = 50;

/** Never returns the webhook secrets (plaintext or encrypted) of an Organization over the wire, only whether one is stored. */
function serializeOrganization(org: Organization) {
  const { alertWebhookSecret, alertWebhookSecretEnc, billingWebhookSecret, billingWebhookSecretEnc, ...rest } = org;
  return {
    ...rest,
    alertWebhookConfigured: Boolean(alertWebhookSecret || alertWebhookSecretEnc),
    billingWebhookConfigured: Boolean(billingWebhookSecret || billingWebhookSecretEnc),
  };
}

function serializeApiKey(k: ApiKey) {
  return {
    id: k.id,
    orgId: k.orgId,
    name: k.name,
    keyPrefix: k.keyPrefix,
    scope: k.scope.toUpperCase() as 'ORG' | 'ADMIN',
    lastUsedAt: k.lastUsedAt ? k.lastUsedAt.toISOString() : null,
    revokedAt: k.revokedAt ? k.revokedAt.toISOString() : null,
    createdAt: k.createdAt.toISOString(),
  };
}

@ApiTags('admin · organizations')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, PermissionGuard, ApiKeyThrottlerGuard)
@RequirePermissions('org:manage')
@SkipThrottle({ org: true })
@Controller('v1/admin/organizations')
export class AdminOrganizationsController {
  constructor(
    private readonly orgs: OrganizationsService,
    private readonly apiKeys: ApiKeyService,
    private readonly usageSvc: UsageService,
    private readonly csv: CsvStreamService,
    @Optional() private readonly hierarchy?: OrgHierarchyService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create organization' })
  @ApiResponse({ status: 201 })
  async create(@Body() dto: CreateOrgDto) {
    return serializeOrganization(await this.orgs.create(dto));
  }

  // TOKSVC-PERF-014: real keyset pagination — previously an unbounded
  // repo.find() with no take/limit behind a fake {items, nextCursor:null}
  // envelope. Mirrors AdminApiKeysController's limit/cursor query params.
  @Get()
  @ApiOperation({ summary: 'List organizations — paginated' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  async list(@Query('limit') limitRaw?: string, @Query('cursor') cursor?: string) {
    const limit = limitRaw !== undefined ? Math.min(Math.max(1, parseInt(limitRaw, 10) || DEFAULT_ORG_PAGE_SIZE), MAX_ORG_PAGE_SIZE) : DEFAULT_ORG_PAGE_SIZE;
    const { items, nextCursor } = await this.orgs.list({ limit, cursor });
    return { items: items.map(serializeOrganization), nextCursor };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get organization' })
  async get(@Param('id', new ParseUUIDPipe()) id: string) {
    return serializeOrganization(await this.orgs.get(id));
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update organization' })
  async update(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: UpdateOrgDto) {
    return serializeOrganization(await this.orgs.update(id, dto));
  }

  @Get(':id/tree')
  @ApiOperation({ summary: 'Get full N-level organization hierarchy tree rooted at :id' })
  async getTree(@Param('id', new ParseUUIDPipe()) id: string) {
    if (!this.hierarchy) throw new BadRequestException('Org hierarchy service unavailable');
    return this.hierarchy.getTree(id);
  }

  @Get(':id/descendants')
  @ApiOperation({ summary: 'List organization and all descendants (flat closure view)' })
  async listDescendants(@Param('id', new ParseUUIDPipe()) id: string) {
    if (!this.hierarchy) throw new BadRequestException('Org hierarchy service unavailable');
    const items = await this.hierarchy.listDescendants(id);
    return { items, nextCursor: null };
  }

  @Post(':id/reparent')
  @ApiOperation({ summary: 'Reparent an organization (atomic cycle check + closure rebuild + billing/pool cascade)' })
  async reparent(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: ReparentOrgDto) {
    if (!this.hierarchy) throw new BadRequestException('Org hierarchy service unavailable');
    return serializeOrganization(await this.hierarchy.reparent(id, dto.parentOrgId ?? null));
  }

  @Get(':id/api-keys')
  @ApiOperation({ summary: 'List org API keys (no plaintext, no hash)' })
  async listKeys(@Param('id', new ParseUUIDPipe()) orgId: string) {
    await this.orgs.get(orgId);
    const rows = await this.apiKeys.listByOrgId(orgId);
    // Include nextCursor to match the house {items, nextCursor} envelope (BOC-4).
    // Consumer heads-up: token-svc-ui and web callers of GET :id/api-keys must
    // read .items instead of treating the response as a bare array.
    return { items: rows.map(serializeApiKey), nextCursor: null };
  }

  @Post(':id/api-keys')
  // The plaintext key is returned exactly once — it must never be cached by a
  // proxy or the browser.
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Issue org API key (plaintext returned once)' })
  async issueKey(@Param('id', new ParseUUIDPipe()) orgId: string, @Body() dto: IssueKeyDto) {
    await this.orgs.get(orgId);
    const { plaintext, record } = await this.apiKeys.issue({ scope: 'org', orgId, name: dto.name });
    return { id: record.id, name: record.name, prefix: record.keyPrefix, plaintext };
  }

  @Delete(':id/api-keys/:keyId')
  @ApiOperation({ summary: 'Revoke org API key' })
  async revokeKey(@Param('id', new ParseUUIDPipe()) orgId: string, @Param('keyId', new ParseUUIDPipe()) keyId: string) {
    await this.apiKeys.revoke(keyId, orgId);
    return { revoked: true };
  }

  @Get(':id/webhooks')
  @ApiOperation({ summary: 'Get alert/billing webhook configuration (secrets redacted)' })
  async getWebhooks(@Param('id', new ParseUUIDPipe()) orgId: string) {
    const org = await this.orgs.get(orgId);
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

  @Put(':id/webhooks')
  @ApiOperation({ summary: 'Update alert/billing webhooks and recipients' })
  async updateWebhooks(@Param('id', new ParseUUIDPipe()) orgId: string, @Body() dto: UpdateWebhooksDto) {
    return serializeOrganization(await this.orgs.update(orgId, dto));
  }

  @Get(':id/usage')
  @ApiOperation({ summary: 'List usage events for an org (paginated)' })
  @ApiQuery({ name: 'from', required: false, type: String, description: 'ISO-8601 lower bound (inclusive)' })
  @ApiQuery({ name: 'to', required: false, type: String, description: 'ISO-8601 upper bound (exclusive)' })
  @ApiQuery({ name: 'cursor', required: false, type: String, description: 'Opaque pagination cursor from a previous response' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Page size (1-500, default 100)' })
  @ApiQuery({
    name: 'maskTierServed',
    required: false,
    type: Boolean,
    description:
      "SEC-B-04: when 'true', mask the real served model for KF-tier rows (nulls modelId/modelPriceId, adds a tierLabel) instead of the underlying identity. svc's org-facing proxy always sets this; a platform-admin caller should omit it to keep full fidelity. Any value other than the exact string 'true' (including absence) is treated as false.",
  })
  async listUsage(@Param('id', new ParseUUIDPipe()) orgId: string, @Query('from') from?: string, @Query('to') to?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string, @Query('maskTierServed') maskTierServed?: string) {
    await this.orgs.get(orgId);
    const { items, nextCursor } = await this.usageSvc.listForOrg(orgId, {
      from,
      to,
      cursor,
      limit: limit !== undefined ? Number(limit) : undefined,
    });
    return { items: items.map((e) => serializeUsageEvent(e, maskTierServed === 'true')), nextCursor };
  }

  /**
   * Stream raw usage_events for an org as CSV. Producer leg for the
   * OrgUsageHistory export feature in token-svc-ui (svc proxy + UI legs land
   * separately, built against this contract) — see
   * meta/todo_and_plans/2026-07-02-usage-csv-export-spec.md.
   *
   * Reuses CsvStreamService.lines() AS-IS (billing-export/services/csv-stream.service.ts)
   * — the same pg-cursor-streamed usage_events ⋈ models ⋈ llms join, OWASP-safe
   * csvEscape, and header already vetted for the billing-export CSV. No new
   * row-assembly logic: header/columns stay EXACTLY `id, occurred_at, name,
   * description, llm_slug, model_slug, input_tokens, output_tokens,
   * cache_write_tokens, cache_read_tokens, cost_cents` (no currency column;
   * no runId column — UsageEvent carries no structured run reference, only
   * an untyped metadata jsonb).
   *
   * Unlike the paginated JSON `:id/usage` route above, `from`/`to` are
   * REQUIRED here: an unranged full-history stream is a resource risk the
   * paginated path doesn't have.
   */
  @Get(':id/usage.csv')
  @ApiOperation({ summary: 'Stream raw usage events for an org as CSV' })
  @ApiQuery({ name: 'from', required: true, type: String, description: 'ISO-8601 lower bound (inclusive)' })
  @ApiQuery({ name: 'to', required: true, type: String, description: 'ISO-8601 upper bound (exclusive)' })
  @ApiQuery({
    name: 'maskTierServed',
    required: false,
    type: Boolean,
    description:
      "SEC-B-01c: when 'true', mask the real served vendor/model for KF-tier rows behind an opaque tier label instead of the underlying identity. svc's org-facing proxy always sets this; a platform-admin caller should omit it to keep full fidelity. Any value other than the exact string 'true' (including absence) is treated as false.",
  })
  @ApiResponse({ status: 200, description: 'CSV stream (text/csv)' })
  @ApiResponse({ status: 400, description: 'Missing or invalid from/to' })
  @ApiResponse({ status: 404, description: 'Organization not found' })
  async downloadUsageCsv(@Param('id', new ParseUUIDPipe()) orgId: string, @Query('from') from: string, @Query('to') to: string, @Res() res: Response): Promise<void> {
    await this.orgs.get(orgId);
    this.validateDateRange(from, to);

    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="usage-${orgId}-${from}-${to}.csv"`);

    await streamCsvLines(res, this.csv.lines(orgId, new Date(from), new Date(to)), { idleTimeoutMs: resolveCsvIdleTimeoutMs() });
  }

  /**
   * Validate a from/to pair; throws BadRequestException on bad input. Mirrors
   * AdminUsageController.validateDateRange() (from strictly before to).
   * Note: naive datetime strings without a Z/offset parse as server-local
   * time in V8, while Postgres canonicalises to UTC — always pass
   * fully-qualified ISO-8601 strings (with Z or +HH:MM) to avoid skew.
   */
  private validateDateRange(from: string, to: string): void {
    const fromDate = new Date(from);
    if (Number.isNaN(fromDate.getTime())) throw new BadRequestException(`from must be ISO-8601 (got '${from}')`);
    const toDate = new Date(to);
    if (Number.isNaN(toDate.getTime())) throw new BadRequestException(`to must be ISO-8601 (got '${to}')`);
    if (fromDate >= toDate) throw new BadRequestException(`from must be before to (got from='${from}', to='${to}')`);
  }
}
