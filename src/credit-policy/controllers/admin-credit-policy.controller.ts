import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { CreditVerdictDTO } from '../../dto/creditCheck.dto.js';
import { CreditPolicyDTO } from '../../dto/creditPolicy.dto.js';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { PermissionGuard } from '../../auth/guards/permission.guard.js';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { CreditGateService } from '../services/credit-gate.service.js';
import { BILLING_TERMS_FIELDS, CreditPolicyService, type UpsertCreditPolicyInput } from '../services/credit-policy.service.js';
import { PeriodCloseService } from '../services/period-close.service.js';
import { CreditMeteringResponseDto, SetCreditMeteringDto } from '../dto/setCreditMetering.dto.js';
import { UpdateCreditPolicyDto } from '../dto/updateCreditPolicy.dto.js';
import { toCreditPolicyDTO, toCreditVerdictDTO } from '../shared/serializers.js';

/**
 * Flux D Task 6 — ADMIN credit-policy surface.
 *
 * `check` is the route svc's future BudgetGate.assertCreditsAvailable (Task 8)
 * calls read-only before enqueueing a run — mirrors
 * admin-budget-reservation.controller.ts's guard stack and
 * `v1/admin/organizations/:orgId/...` path shape. `policy` GET/PATCH is the
 * billing-terms read/write surface: svc's proxy layer (Task 9) splits the
 * PATCH body between PLATFORM_ADMIN-only fields and the ORG_BUDGET_MANAGE
 * `thresholdPercents` field — token-svc itself has no RBAC concept beyond the
 * admin key, so it accepts the full `UpdateCreditPolicyDTO` unconditionally.
 */

function touchesBillingTerms(dto: UpdateCreditPolicyDto): boolean {
  return BILLING_TERMS_FIELDS.some((field) => dto[field] !== undefined);
}

@ApiTags('admin · credit policy')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, PermissionGuard, ApiKeyThrottlerGuard)
@RequirePermissions('credit:read')
@SkipThrottle({ org: true })
@Controller('v1/admin/organizations/:orgId/credit')
export class AdminCreditPolicyController {
  constructor(
    private readonly gate: CreditGateService,
    private readonly policy: CreditPolicyService,
    private readonly periodClose: PeriodCloseService,
  ) {}

  @Post('check')
  @HttpCode(200)
  @ApiOperation({ summary: 'Credit verdict for an org (configured/canProceed/blockedBy + period-scoped balance).' })
  @ApiResponse({ status: 200, type: CreditVerdictDTO })
  async check(@Param('orgId', new ParseUUIDPipe()) orgId: string): Promise<CreditVerdictDTO> {
    return toCreditVerdictDTO(await this.gate.creditVerdict(orgId));
  }

  @Get('policy')
  @ApiOperation({ summary: "Effective credit policy for an org (built-in defaults when the org hasn't been configured yet)." })
  @ApiResponse({ status: 200, type: CreditPolicyDTO })
  async getPolicy(@Param('orgId', new ParseUUIDPipe()) orgId: string): Promise<CreditPolicyDTO> {
    const [policy, latestChange] = await Promise.all([
      this.policy.getForOrg(orgId),
      this.policy.getLatestMeteringChange(orgId),
    ]);
    return toCreditPolicyDTO(policy, new Date(), latestChange);
  }

  @Patch('policy')
  @ApiOperation({ summary: 'Partial-merge update of the credit policy (omitted fields keep their prior value).' })
  @ApiResponse({ status: 200, type: CreditPolicyDTO })
  @ApiResponse({ status: 422, description: 'The update would leave the org with no usable credit limit (no allotment, no overage cap, no live grant).' })
  async updatePolicy(@Param('orgId', new ParseUUIDPipe()) orgId: string, @Body() dto: UpdateCreditPolicyDto): Promise<CreditPolicyDTO> {
    const change: UpsertCreditPolicyInput = {
      ...(dto.billingMode !== undefined ? { billingMode: dto.billingMode } : {}),
      ...(dto.billingPeriod !== undefined ? { billingPeriod: dto.billingPeriod } : {}),
      ...(dto.allotmentCredits !== undefined ? { allotmentCredits: BigInt(dto.allotmentCredits) } : {}),
      ...(dto.overageCapCredits !== undefined ? { overageCapCredits: dto.overageCapCredits === null ? null : BigInt(dto.overageCapCredits) } : {}),
      ...(dto.rolloverPercent !== undefined ? { rolloverPercent: dto.rolloverPercent } : {}),
      ...(dto.negotiatedOverageRateMicroCents !== undefined ? { negotiatedOverageRateMicroCents: dto.negotiatedOverageRateMicroCents === null ? null : BigInt(dto.negotiatedOverageRateMicroCents) } : {}),
      ...(dto.thresholdPercents !== undefined ? { thresholdPercents: dto.thresholdPercents } : {}),
      ...(dto.dailyCutoffCredits !== undefined ? { dailyCutoffCredits: dto.dailyCutoffCredits === null ? null : BigInt(dto.dailyCutoffCredits) } : {}),
      ...(dto.weeklyCutoffCredits !== undefined ? { weeklyCutoffCredits: dto.weeklyCutoffCredits === null ? null : BigInt(dto.weeklyCutoffCredits) } : {}),
      ...(dto.dailyWarningCredits !== undefined ? { dailyWarningCredits: dto.dailyWarningCredits === null ? null : BigInt(dto.dailyWarningCredits) } : {}),
      ...(dto.weeklyWarningCredits !== undefined ? { weeklyWarningCredits: dto.weeklyWarningCredits === null ? null : BigInt(dto.weeklyWarningCredits) } : {}),
      ...(dto.outagePolicy !== undefined ? { outagePolicy: dto.outagePolicy } : {}),
      ...(dto.degradedCapCreditsMicro !== undefined ? { degradedCapCreditsMicro: dto.degradedCapCreditsMicro === null ? null : BigInt(dto.degradedCapCreditsMicro) } : {}),
    };
    const updated = touchesBillingTerms(dto) ? await this.periodClose.changeTerms(orgId, change) : await this.policy.upsert(orgId, change);
    return toCreditPolicyDTO(updated);
  }

  @Put('metering')
  @ApiOperation({ summary: 'Lift the credit limit of an org, or put it back. Audited; the only way to make an org unmetered.' })
  @ApiResponse({ status: 200, type: CreditMeteringResponseDto })
  async setMetering(@Param('orgId', new ParseUUIDPipe()) orgId: string, @Body() dto: SetCreditMeteringDto, @Req() req: { apiKeyId?: string }): Promise<CreditMeteringResponseDto> {
    const changed = await this.policy.setMetering(orgId, dto.metered, dto.reason, req.apiKeyId ?? 'unknown');
    return { metered: dto.metered, changed };
  }
}
