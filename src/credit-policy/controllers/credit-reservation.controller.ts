import { Body, Controller, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { CreditReservationService } from '../services/credit-reservation.service.js';
import { ReserveCreditDto } from '../dto/reserve-credit.dto.js';
import { ConsumeCreditDto, ExtendCreditDto, ReleaseCreditDto } from '../dto/release-credit.dto.js';
import { ReserveCreditResponseDTO } from '../dto/reserve-credit-response.dto.js';
import { toCreditReserveResponseDTO } from '../shared/serializers.js';

/**
 * TOK-BUG-002 — atomic credit reserve/release/consume for the svc → token-svc
 * internal trust boundary. The credit-side analogue of
 * AdminBudgetReservationController: svc's run-admission gate calls /credit/reserve
 * (in addition to /budget/reserve) so concurrent/in-flight runs can no longer
 * collectively overshoot the PREPAID allotment, then /consume on a real charge or
 * /release on abort.
 *
 * Admin-scoped (X-Admin-Key); the target org is the `:orgId` path param. Shares
 * the `v1/admin/organizations/:orgId/credit` prefix with AdminCreditPolicyController
 * (distinct sub-routes: check/policy there, reserve/release/consume here).
 */
@ApiTags('admin · credit')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/organizations/:orgId/credit')
export class CreditReservationController {
  constructor(private readonly reservations: CreditReservationService) {}

  @Post('reserve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Atomically reserve credits against the effective limit. 200 on both grant and (in-band) refusal.' })
  @ApiResponse({ status: 200, type: ReserveCreditResponseDTO, description: 'Verdict + reservation handle. Over-cap is canProceed:false, NOT a 4xx.' })
  async reserve(@Param('orgId', new ParseUUIDPipe()) orgId: string, @Body() dto: ReserveCreditDto): Promise<ReserveCreditResponseDTO> {
    return toCreditReserveResponseDTO(await this.reservations.reserve(orgId, dto.amountCreditsMicro, new Date(), dto.idempotencyKey));
  }

  @Post('release')
  @HttpCode(200)
  @ApiOperation({ summary: 'Release an unconsumed credit reservation (idempotent; no-op if already released/consumed).' })
  @ApiResponse({ status: 200, description: '{ released, status }' })
  release(@Param('orgId', new ParseUUIDPipe()) orgId: string, @Body() dto: ReleaseCreditDto) {
    return this.reservations.release(orgId, dto.reservationId);
  }

  @Post('consume')
  @HttpCode(200)
  @ApiOperation({ summary: 'Consume a credit reservation on a real charge (idempotent; the hold stops counting once the spend is recorded).' })
  @ApiResponse({
    status: 200,
    description: "{ consumed, status } — status 'expired' (TOK-BUG-012) means the reaper reclaimed this hold before the charge landed: the capacity was freed and may already be re-reserved, so re-gate instead of treating it as a duplicate call.",
  })
  consume(@Param('orgId', new ParseUUIDPipe()) orgId: string, @Body() dto: ConsumeCreditDto) {
    return this.reservations.consume(orgId, dto.reservationId, dto.actualCreditsMicro);
  }

  @Post('extend')
  @HttpCode(200)
  @ApiOperation({ summary: 'Heartbeat a still-running hold, pushing its soft expiry out by another max-hold TTL (TOK-BUG-012).' })
  @ApiResponse({
    status: 200,
    description:
      "{ extended, status, expiresAt } — call this on an interval shorter than CREDIT_RESERVATION_MAX_HOLD_MS for any run whose admission→charge window can exceed it, or the reaper will reclaim a LIVE hold. status 'expired' means it already did.",
  })
  extend(@Param('orgId', new ParseUUIDPipe()) orgId: string, @Body() dto: ExtendCreditDto) {
    return this.reservations.extend(orgId, dto.reservationId, new Date(), dto.ttlMs);
  }
}
