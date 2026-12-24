import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn, type Relation } from 'typeorm';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { Organization } from '../../organizations/entities/organization.entity.js';

/**
 * `released` = the owner deliberately aborted; `consumed` = the owner charged;
 * `expired` = the REAPER reclaimed the hold (TOK-BUG-012). The last one is a
 * status of its own precisely so `consume()`/`extend()` can tell the owning run
 * "your capacity was taken back" apart from a benign double-call — see
 * CreditReservationService and migration 1781100000000.
 */
export type CreditReservationStatus = 'held' | 'released' | 'consumed' | 'expired';

/**
 * TOK-BUG-002: atomic credit-side hold, mirroring BudgetReservation on the
 * credit ledger.
 *
 * The budget side takes an atomic hold in a single conditional UPSERT gated by
 * the `usage_rollups` row lock. The credit side has NO equivalent accumulator
 * row to lock — spend/allotment are computed from SUMs over usage_events /
 * flow_compute_events / credit_grants — so CreditReservationService serialises
 * concurrent reservers with a per-org `pg_advisory_xact_lock`, re-sums the
 * period ledger inside that critical section, and inserts the `held` row. The
 * held sum then subtracts from available credit (in reserve AND in
 * CreditGateService.creditVerdict), so concurrent/in-flight runs can no longer
 * collectively overshoot the PREPAID cap.
 *
 * The hold is scoped to the billing period it gates (period_start/period_end
 * from resolveBillingPeriod) so the held-sum query and the reaper both key on
 * the exact period. Amount is bigint MICRO-credits — the same unit as
 * usage_events.credits_charged_micro — so many sub-credit holds sum without
 * rounding drift.
 */
@Entity({ name: 'credit_reservations' })
export class CreditReservation {
  @PrimaryGeneratedColumn('uuid', { name: 'id' }) id!: string;

  @Column({ name: 'org_id', type: 'uuid' }) orgId!: string;
  // Matches the migration's `ON DELETE CASCADE` FK (CLAUDE.md tenant-FK invariant).
  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  /** Held amount in bigint MICRO-credits (matches usage_events.credits_charged_micro). */
  @Column({ name: 'amount_credits_micro', type: 'bigint', transformer: bigintTransformer }) amountCreditsMicro!: bigint;

  @Column({ name: 'status', type: 'enum', enum: ['held', 'released', 'consumed', 'expired'], enumName: 'credit_reservation_status', default: 'held' })
  status!: CreditReservationStatus;

  @Column({ name: 'idempotency_key', type: 'varchar', length: 200, nullable: true }) idempotencyKey!: string | null;

  /** The billing period this hold gates — the held-sum query and reaper key on it. */
  @Column({ name: 'period_start', type: 'timestamptz' }) periodStart!: Date;
  @Column({ name: 'period_end', type: 'timestamptz' }) periodEnd!: Date;

  /** Soft-expiry backstop: the reaper releases a still-`held` row past this. */
  @Column({ name: 'expires_at', type: 'timestamptz' }) expiresAt!: Date;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}
