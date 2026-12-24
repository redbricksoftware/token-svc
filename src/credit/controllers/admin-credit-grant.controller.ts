import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { CreditGrantSourceENUM, type PageResultDTO } from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { CreditGrantService } from '../services/credit-grant.service.js';
import { CreateCreditGrantDTO, CreditGrantRowDTO, toCreditGrantDTO } from '../dto/create-credit-grant.dto.js';

/**
 * FLUX-UX-3 C2 (T5) — the ops manual credit-grant capability: the endpoint a
 * human uses to give (or claw back from) an org's balance without a Stripe
 * payment. The capability that was flatly missing before this.
 *
 * `source` is ALWAYS CreditGrantSourceENUM.ADJUSTMENT (plan correction K3,
 * binding): a new enum member would need `ALTER TYPE ... ADD VALUE` *and*
 * would fall outside the amount CHECK relaxed for source='ADJUSTMENT' by
 * migration 1781035000000 (7c7438f), silently breaking negative ops grants.
 * Provenance ("this was an ops adjustment, not a plan allotment/top-up/promo")
 * lives in `metadata.kind = 'OPS_ADJUSTMENT'` instead of a dedicated enum
 * member.
 *
 * Negative amounts (clawbacks) are permitted — `CreditGrantService.grant`
 * already floors them at a zero org balance in one guarded statement
 * (TOK-QUAL-005); this controller does not duplicate that guard, it only
 * requires a non-empty `reason` and a required `idempotencyKey` so a retried
 * admin click cannot double-grant (`grant()` already implements
 * `ON CONFLICT (org_id, idempotency_key) ... DO NOTHING` and returns the prior
 * row on replay).
 *
 * Guard stack + path prefix mirror AdminCreditPolicyController exactly (same
 * `v1/admin/organizations/:orgId/credit` base) — a separate controller class
 * rather than a new method on that one because T2 owns credit-policy/ for this
 * campaign wave (FLUX-UX contention map) while this ships against src/credit/.
 */
@ApiTags('admin · credit grants')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/organizations/:orgId/credit')
export class AdminCreditGrantController {
  constructor(private readonly grants: CreditGrantService) {}

  @Get('grants')
  @ApiOperation({ summary: 'List credit grants and adjustments for an organization (newest first, cursor-paginated).' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  async list(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ): Promise<PageResultDTO<CreditGrantRowDTO>> {
    let limit: number | undefined;
    if (limitRaw !== undefined) {
      const parsed = Number(limitRaw);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new BadRequestException('limit must be a positive finite number');
      }
      limit = parsed;
    }
    const page = await this.grants.listForOrg(orgId, { limit, cursor });
    return { items: page.items.map(toCreditGrantDTO), nextCursor: page.nextCursor };
  }

  @Post('grants')
  @ApiOperation({ summary: "Issue (or claw back, via a negative amount) an ops credit grant for an org. source is always ADJUSTMENT; provenance is metadata.kind='OPS_ADJUSTMENT'." })
  @ApiResponse({ status: 201, type: CreditGrantRowDTO })
  @ApiResponse({ status: 400, description: 'A clawback (negative amount) that would take the org below a zero balance, or source-mismatch — see CreditGrantService.grant.' })
  async grant(@Param('orgId', new ParseUUIDPipe()) orgId: string, @Body() dto: CreateCreditGrantDTO): Promise<CreditGrantRowDTO> {
    const grant = await this.grants.grant({
      orgId,
      source: CreditGrantSourceENUM.ADJUSTMENT,
      amountCredits: BigInt(dto.amountCredits),
      idempotencyKey: dto.idempotencyKey,
      metadata: { kind: 'OPS_ADJUSTMENT', actorUserId: dto.actorUserId, reason: dto.reason },
    });
    return toCreditGrantDTO(grant);
  }
}
