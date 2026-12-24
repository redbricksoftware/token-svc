import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import type { CreditGrant } from '../entities/credit-grant.entity.js';

/**
 * FLUX-UX-3 C2 (T5) — request body for POST v1/admin/organizations/:orgId/credit/grants.
 *
 * `amountCredits` accepts a LEADING MINUS, unlike every other money-string DTO
 * in this codebase (`@IsNumberString({ no_symbols: true })` — see set-peg.dto.ts,
 * reserve-credit.dto.ts, upsert-budget-config.dto.ts): a negative amount here is
 * a deliberate clawback (bryced ruling #3 / TOK-QUAL-005). This DTO only checks
 * shape; `CreditGrantService.grant`'s balance-floor guard is what actually keeps
 * a clawback from taking an org negative — this class does not duplicate it.
 *
 * `source` is NOT a field here — the controller always passes
 * `CreditGrantSourceENUM.ADJUSTMENT` (plan correction K3: reusing the existing
 * enum member, never minting a new one). `actorUserId` is required because this
 * DTO is the WIRE contract from svc's proxy, not the caller-facing shape the
 * platform-admin UI posts — svc derives it from the verified JWT and threads it
 * in; it is never accepted directly from an org-facing caller.
 */
export class CreateCreditGrantDTO {
  @ApiProperty({ type: 'string', description: 'Whole credits to grant. A negative value is a clawback and is floored at a zero org balance by CreditGrantService.' })
  @Matches(/^-?\d+$/, { message: 'amountCredits must be an integer string, optionally prefixed with -' })
  amountCredits!: string;

  @ApiProperty({ type: 'string', description: 'Why this grant/clawback was made — persisted in the grant row metadata for provenance.' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(1000)
  reason!: string;

  @ApiProperty({ type: 'string', description: 'Caller-supplied dedup key; a retry returns the original grant rather than creating a second one.' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(200)
  idempotencyKey!: string;

  @ApiProperty({ type: 'string', format: 'uuid', description: 'The acting platform admin, threaded by the svc proxy for audit provenance.' })
  @IsUUID()
  actorUserId!: string;
}

/** Response shape for POST v1/admin/organizations/:orgId/credit/grants — the created (or idempotently-replayed) grant row. */
export class CreditGrantRowDTO {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  orgId!: string;

  @ApiProperty({ enum: CreditGrantSourceENUM })
  source!: CreditGrantSourceENUM;

  @ApiProperty({ type: String, description: 'Whole credits (signed integer string).' })
  amountCredits!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  grantedAt!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  expiresAt!: string | null;

  @ApiProperty({ type: String, nullable: true })
  periodKey!: string | null;

  @ApiProperty({ type: Object })
  metadata!: Record<string, unknown>;

  @ApiProperty({ type: String, nullable: true })
  idempotencyKey!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
}

/** bigint/Date -> string at the response boundary, mirroring credit-policy/shared/serializers.ts's convention. */
export function toCreditGrantDTO(g: CreditGrant): CreditGrantRowDTO {
  return {
    id: g.id,
    orgId: g.orgId,
    source: g.source,
    amountCredits: g.amountCredits.toString(),
    grantedAt: g.grantedAt.toISOString(),
    expiresAt: g.expiresAt === null ? null : g.expiresAt.toISOString(),
    periodKey: g.periodKey,
    metadata: g.metadata,
    idempotencyKey: g.idempotencyKey,
    createdAt: g.createdAt.toISOString(),
  };
}
