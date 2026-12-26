import { Body, Controller, ForbiddenException, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { LeaseCreditResponseDTO, RenewCreditLeaseResponseDTO } from '@redbricksoftware/token-svc-sdk/types';
import { IsInt, IsNumberString, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator.js';
import type { RequestWithApiAuth } from '../../auth/guards/auth-context.helper.js';
import { OrgOrAdminApiKeyGuard } from '../../auth/guards/org-or-admin-api-key.guard.js';
import { PermissionGuard } from '../../auth/guards/permission.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import { ConsumeCreditDto, ExtendCreditDto, ReleaseCreditDto } from '../dto/release-credit.dto.js';
import { ReserveCreditResponseDTO } from '../dto/reserve-credit-response.dto.js';
import { ReserveCreditDto } from '../dto/reserve-credit.dto.js';
import { CreditReservationService } from '../services/credit-reservation.service.js';
import { toCreditReserveResponseDTO } from '../shared/serializers.js';

export class LeaseCreditDto {
  @ApiProperty({ type: String }) @IsNumberString({ no_symbols: true }) amountCreditsMicro!: string;
  @ApiPropertyOptional({ type: Number }) @IsOptional() @IsInt() @Min(1_000) @Max(3_600_000) ttlMs?: number;
  @ApiPropertyOptional({ type: String }) @IsOptional() @IsString() @MaxLength(200) instanceId?: string;
  @ApiPropertyOptional({ type: String }) @IsOptional() @IsString() @MaxLength(200) idempotencyKey?: string;
}

export class RenewCreditLeaseDto {
  @ApiProperty({ type: String }) @IsNumberString({ no_symbols: true }) spentCreditsMicro!: string;
  @ApiPropertyOptional({ type: String }) @IsOptional() @IsNumberString({ no_symbols: true }) nextAmountCreditsMicro?: string;
  @ApiPropertyOptional({ type: Number }) @IsOptional() @IsInt() @Min(1_000) @Max(3_600_000) ttlMs?: number;
}

/**
 * Org-scoped credit reservation and local-lease endpoints.
 *
 * Allows tenant runtime keys (`credit:reserve`) to reserve, consume, release,
 * extend, acquire leases, and renew leases WITHOUT requiring a god-mode admin key
 * on the hot path.
 */
@ApiTags('credit · reservations & leases')
@ApiSecurity('orgKey')
@ApiSecurity('adminKey')
@UseGuards(OrgOrAdminApiKeyGuard, PermissionGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ admin: true })
@Controller('v1/organizations/:orgId/credit')
export class OrgCreditReservationController {
  constructor(private readonly reservations: CreditReservationService) {}

  private assertOrgMatches(orgId: string, req: RequestWithApiAuth): void {
    if (req.apiKey?.scope === 'org' && req.apiKey.scopeMode !== 'org_subtree' && req.orgId?.toLowerCase() !== orgId.toLowerCase()) {
      throw new ForbiddenException("Cannot operate on another org's credit reservations");
    }
  }

  @Post('reserve')
  @HttpCode(200)
  @RequirePermissions('credit:reserve')
  @ApiOperation({ summary: 'Org-scoped atomic credit reservation' })
  @ApiResponse({ status: 200, type: ReserveCreditResponseDTO })
  async reserve(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: ReserveCreditDto,
    @Req() req: RequestWithApiAuth,
  ): Promise<ReserveCreditResponseDTO> {
    this.assertOrgMatches(orgId, req);
    return toCreditReserveResponseDTO(await this.reservations.reserve(orgId, dto.amountCreditsMicro, new Date(), dto.idempotencyKey));
  }

  @Post('release')
  @HttpCode(200)
  @RequirePermissions('credit:reserve')
  @ApiOperation({ summary: 'Org-scoped credit reservation release' })
  release(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: ReleaseCreditDto,
    @Req() req: RequestWithApiAuth,
  ) {
    this.assertOrgMatches(orgId, req);
    return this.reservations.release(orgId, dto.reservationId);
  }

  @Post('consume')
  @HttpCode(200)
  @RequirePermissions('credit:reserve')
  @ApiOperation({ summary: 'Org-scoped credit reservation consume' })
  consume(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: ConsumeCreditDto,
    @Req() req: RequestWithApiAuth,
  ) {
    this.assertOrgMatches(orgId, req);
    return this.reservations.consume(orgId, dto.reservationId, dto.actualCreditsMicro);
  }

  @Post('extend')
  @HttpCode(200)
  @RequirePermissions('credit:reserve')
  @ApiOperation({ summary: 'Org-scoped credit reservation heartbeat extend' })
  extend(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: ExtendCreditDto,
    @Req() req: RequestWithApiAuth,
  ) {
    this.assertOrgMatches(orgId, req);
    return this.reservations.extend(orgId, dto.reservationId, new Date(), dto.ttlMs);
  }

  @Post('lease')
  @HttpCode(200)
  @RequirePermissions('credit:reserve')
  @ApiOperation({ summary: 'Acquire a short-lived local credit lease chunk (eliminates per-call network hops)' })
  async lease(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: LeaseCreditDto,
    @Req() req: RequestWithApiAuth,
  ): Promise<LeaseCreditResponseDTO> {
    this.assertOrgMatches(orgId, req);
    const res = await this.reservations.acquireLease(orgId, dto.amountCreditsMicro, {
      ttlMs: dto.ttlMs,
      idempotencyKey: dto.idempotencyKey,
    });
    return {
      ...toCreditReserveResponseDTO(res),
      expiresAt: res.expiresAt ? res.expiresAt.toISOString() : null,
      leaseTtlMs: res.leaseTtlMs,
      outagePolicy: res.outagePolicy,
    };
  }

  @Post('lease/:leaseId/renew')
  @HttpCode(200)
  @RequirePermissions('credit:reserve')
  @ApiOperation({ summary: 'Atomically settle actual spend from a lease and acquire the next lease chunk' })
  async renewLease(
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('leaseId', new ParseUUIDPipe()) leaseId: string,
    @Body() dto: RenewCreditLeaseDto,
    @Req() req: RequestWithApiAuth,
  ): Promise<RenewCreditLeaseResponseDTO> {
    this.assertOrgMatches(orgId, req);
    const res = await this.reservations.renewLease(orgId, leaseId, {
      spentCreditsMicro: dto.spentCreditsMicro,
      nextAmountCreditsMicro: dto.nextAmountCreditsMicro,
      ttlMs: dto.ttlMs,
    });
    return {
      ...toCreditReserveResponseDTO(res),
      expiresAt: res.expiresAt ? res.expiresAt.toISOString() : null,
      leaseTtlMs: res.leaseTtlMs,
      outagePolicy: res.outagePolicy,
      settledStatus: res.settledStatus,
      releasedDeltaMicro: res.releasedDeltaMicro,
    };
  }
}
