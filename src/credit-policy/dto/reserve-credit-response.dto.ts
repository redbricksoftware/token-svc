import { ApiProperty } from '@nestjs/swagger';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditCapWindowENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditCapWindow.enum';
import { CreditReserveBlockerENUM } from '../shared/credit-reserve-blocker.enum.js';

/**
 * TOK-BUG-002 — 200 response for POST .../credit/reserve.
 *
 * A SUPERSET of CreditVerdictDTO (adds `reservationId` + `heldCredits`) so svc's
 * admission gate reads one contract for both the read-only verdict and the atomic
 * reservation. Over-cap (or a billing block) is signalled IN-BAND as
 * 200 + canProceed:false, NOT a 4xx — refusing a reservation is normal control
 * flow. Credit-denominated fields are bigint-as-string on the wire.
 */
export class ReserveCreditResponseDTO {
  /** false = nothing to enforce → canProceed:true, reservationId:null, atomic no-op. */
  @ApiProperty({ type: 'boolean' }) configured!: boolean;

  /** true = fits under the effective limit AND not billing-blocked (hold inserted). */
  @ApiProperty({ type: 'boolean' }) canProceed!: boolean;

  /** Non-null iff configured && canProceed; pass to /release on abort or /consume on charge. */
  @ApiProperty({ type: 'string', nullable: true }) reservationId!: string | null;

  /**
   * Why the reservation was refused; null when canProceed. CREDITS/BILLING carry
   * the same wire strings as the budget path's TokenBudgetBlockerENUM; the
   * IDEMPOTENCY_* / STALE_PERIOD values (TOK-BUG-041) are refusals that are NOT
   * "out of credits" and need a different recovery — see CreditReserveBlockerENUM.
   */
  @ApiProperty({ enum: CreditReserveBlockerENUM, nullable: true }) blockedBy!: CreditReserveBlockerENUM | null;

  /**
   * FLUX-UX-1 C1: which spend window's cap bound a CREDITS refusal — DAY/WEEK
   * for a velocity cap, PERIOD for the billing-period limit. Null for every
   * other outcome. Lets svc tell an Assist user "you have hit today's cap"
   * rather than the much more alarming "you are out of credits".
   */
  @ApiProperty({ enum: CreditCapWindowENUM, enumName: 'CreditCapWindowENUM', nullable: true }) boundWindow!: CreditCapWindowENUM | null;

  @ApiProperty({ enum: BillingModeENUM }) billingMode!: BillingModeENUM;

  @ApiProperty({ type: 'string' }) allotmentCredits!: string;
  @ApiProperty({ type: 'string' }) grantedCredits!: string;
  @ApiProperty({ type: 'string' }) spentCredits!: string;
  /** Outstanding held credits for the period (includes this reservation when granted). */
  @ApiProperty({ type: 'string' }) heldCredits!: string;
  /** grantedCredits − spentCredits − heldCredits (may be negative under POSTPAID overage). */
  @ApiProperty({ type: 'string' }) remainingCredits!: string;
  @ApiProperty({ type: 'string', nullable: true }) overageCapCredits!: string | null;
  @ApiProperty({ type: 'string' }) effectiveLimitCredits!: string;
}
