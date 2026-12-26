import { ConflictException, Controller, Get, Headers, NotFoundException, Param, ParseUUIDPipe, Post, Query, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { ApiKeyService } from '../../auth/services/api-key.service.js';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { SkipThrottle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { Response } from 'express';
import { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { CsvStreamService } from '../services/csv-stream.service.js';
import { SignedUrlService } from '../services/signed-url.service.js';
import { resolveCsvIdleTimeoutMs, streamCsvLines } from '../../shared/csv-http-stream.js';
import { runAsAdmin, runWithOrgSubtree } from '../../db/rls/rls-context.js';

/**
 * The figures of a run are final once its hash is there. Its status says nothing about
 * that: it stays `pending` until the receiver of the webhook has answered, and a
 * receiver may well fetch the file first.
 */
function assertBuilt(run: BillingExportRun): void {
  if (!run.payloadHash) throw new ConflictException('export not ready');
}

/**
 * Streams the per-period `usage_events` CSV for a single export run.
 *
 * Auth model: this route is reached via the `lineItemsUrl` embedded in the
 * outbound billing webhook payload — i.e. it is hit by the customer's billing
 * system, NOT a token-svc admin operator. Authorization is therefore normally
 * the JWT signature on `?sig=...`, and `AdminApiKeyGuard` is intentionally NOT
 * applied to the download route. The admin console reaches it through svc, which
 * sends its admin key and no `sig`; that is accepted too, since the same key can
 * mint a signed URL with `resign` below.
 *
 * BILL-8: the public signed-URL download route is rate-limited per IP/token
 * via the 'org' throttler bucket (same as org-scoped API routes). The resign
 * route is admin-guarded and uses the 'admin' bucket.
 */
@ApiTags('admin · billing-export downloads')
@Controller('v1/admin/organizations')
export class AdminCsvDownloadController {
  constructor(
    @InjectRepository(BillingExportRun)
    private readonly runRepo: Repository<BillingExportRun>,
    private readonly csv: CsvStreamService,
    private readonly signedUrl: SignedUrlService,
    private readonly apiKeys: ApiKeyService,
  ) {}

  @Get(':id/exports/:exportId.csv')
  @ApiOperation({ summary: 'Download monthly billing CSV (signed URL, or an admin key)' })
  // BILL-8: rate-limit per IP/token to prevent abuse. Uses the 'org' throttler
  // bucket. The 'admin' bucket is skipped since this route has no admin auth guard.
  @UseGuards(ApiKeyThrottlerGuard)
  @SkipThrottle({ admin: true })
  @ApiSecurity('adminKey')
  async download(@Param('id', new ParseUUIDPipe()) orgId: string, @Param('exportId', new ParseUUIDPipe()) exportId: string, @Query('sig') sig: string | undefined, @Res() res: Response, @Headers('x-admin-key') adminKey?: string): Promise<void> {
    let isAdminCaller = false;
    if (sig) {
      await this.signedUrl.verify(sig, { exportRunId: exportId, orgId });
    } else {
      if (!adminKey) throw new UnauthorizedException('missing sig');
      if ((await this.apiKeys.verify(adminKey))?.scope !== 'admin') throw new UnauthorizedException('Invalid admin key');
      isAdminCaller = true;
    }

    const executeDownload = async () => {
      const run = await this.runRepo.findOne({ where: { id: exportId, orgId } });
      if (!run) throw new NotFoundException();
      assertBuilt(run);

      await this.csv.assertConsistentWithFrozenTotal(run);

      res.setHeader('content-type', 'text/csv; charset=utf-8');
      res.setHeader('content-disposition', `attachment; filename="export-${exportId}.csv"`);

      // Masks the served identity itself: the route is customer-facing. (TOK-SEC-004)
      await streamCsvLines(res, this.csv.runLines(run.id), { idleTimeoutMs: resolveCsvIdleTimeoutMs() });
    };

    if (isAdminCaller) {
      await runAsAdmin(executeDownload);
    } else {
      await runWithOrgSubtree(orgId, executeDownload);
    }
  }

  /**
   * Mint a fresh short-TTL signed download URL for an export run. Admin-guarded
   * (operator-initiated, unlike the public `.csv` download). For callers
   * that hand the URL on; the admin console downloads through svc with its admin
   * key and does not need it.
   */
  @Post(':id/exports/:exportId/signed-url')
  @UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
  @SkipThrottle({ org: true })
  @ApiSecurity('adminKey')
  @ApiOperation({ summary: 'Re-mint a short-TTL signed download URL for an export run' })
  async resign(@Param('id', new ParseUUIDPipe()) orgId: string, @Param('exportId', new ParseUUIDPipe()) exportId: string): Promise<{ url: string }> {
    const run = await this.runRepo.findOne({ where: { id: exportId, orgId } });
    if (!run) throw new NotFoundException();
    assertBuilt(run);
    const sig = this.signedUrl.sign({ exportRunId: exportId, orgId });
    return { url: `/v1/admin/organizations/${orgId}/exports/${exportId}.csv?sig=${encodeURIComponent(sig)}` };
  }
}
