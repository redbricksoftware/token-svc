import { Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CreditVerdictDTO } from '@redbricksoftware/token-svc-shared-dto/token-svc/creditCheck.dto';
import { OrgOrAdminApiKeyGuard } from '../../auth/guards/org-or-admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { CreditGateService } from '../services/credit-gate.service.js';
import { toCreditVerdictDTO } from '../shared/serializers.js';

// Shape injected by OrgOrAdminApiKeyGuard onto the Express request after
// successful auth (mirrors the retired OrgCreditBalanceController's
// AuthedRequest). req.orgId is set ONLY for an org-scoped key; an admin key
// leaves it undefined and carries apiKey.scope === 'admin' instead.
type AuthedRequest = Request & { orgId?: string; apiKey?: { id: string; scope: 'org' | 'admin' } };

/**
 * Flux D Task 6 — org-scoped credit verdict, for the web meter.
 *
 * Supersedes the narrower CreditBalanceDTO-shaped route that used to live at
 * this exact path (`credit/controllers/org-credit-balance.controller.ts`,
 * Task 16b) — that controller returned a lifetime (non-period-scoped)
 * remainingCredits computed straight off CreditLedgerService. This route
 * returns the richer, period-scoped CreditGateService.creditVerdict instead
 * (canProceed/blockedBy/configured, remainingCredits reset each billing
 * period) — the two controllers cannot coexist at the same
 * `v1/organizations/:orgId/credit` + `balance` path, so the old one was
 * retired rather than shadowed. Auth/authz behavior (OrgOrAdminApiKeyGuard +
 * cross-org 403 + case-insensitive UUID self-check) is preserved unchanged
 * from the retired controller.
 */
@ApiTags('credit')
@ApiSecurity('orgKey')
@ApiSecurity('adminKey')
@UseGuards(OrgOrAdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
@Controller('v1/organizations/:orgId/credit')
export class OrgCreditController {
  constructor(private readonly gate: CreditGateService) {}

  @Get('balance')
  @ApiOperation({ summary: "Org credit verdict (grants, period-scoped spend, canProceed). Org keys may read only their own org's; admin keys may read any." })
  @ApiResponse({ status: 200, type: CreditVerdictDTO })
  async balance(@Param('orgId', new ParseUUIDPipe()) orgId: string, @Req() req: AuthedRequest): Promise<CreditVerdictDTO> {
    // UUIDs are case-insensitive per RFC 4122: req.orgId is DB-sourced
    // (canonical lowercase) while the path orgId preserves the client's
    // casing through ParseUUIDPipe (format-validated, not normalized).
    // Compare case-insensitively so a self-read with a non-canonical-case
    // UUID isn't spuriously 403'd. (Distinct org UUIDs can't collide via
    // casing, so this never widens access.)
    if (req.apiKey?.scope === 'org' && req.orgId?.toLowerCase() !== orgId.toLowerCase()) {
      throw new ForbiddenException("cannot access another org's balance");
    }
    return toCreditVerdictDTO(await this.gate.creditVerdict(orgId));
  }
}
