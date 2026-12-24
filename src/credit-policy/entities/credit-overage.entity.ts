import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { CreditOverageStatusENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditOverageStatus.enum';
import { CREDIT_OVERAGE_STATUSES, type CreditOverageStatus } from './credit-overage-status.js';

// D writes this row (PENDING, from PeriodCloseService.closeThrough, idempotent via
// ON CONFLICT (org_id, period_key) among rows with a close); C reads PENDING rows and stamps INVOICED +
// stripe_invoice_line_ref once the Stripe invoice line is created.
@Entity({ name: 'credit_overage' })
@Index('credit_overage_org_period_uq', ['orgId', 'periodKey'], { unique: true, where: 'close_id IS NOT NULL' })
@Index('credit_overage_status_idx', ['status'])
export class CreditOverage {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'org_id', type: 'uuid' }) orgId!: string;
  @Column({ name: 'period_key', type: 'varchar', length: 32 }) periodKey!: string;
  @Column({ name: 'period_start', type: 'timestamptz' }) periodStart!: Date;
  @Column({ name: 'period_end', type: 'timestamptz' }) periodEnd!: Date;
  // NOT NULL, no DB default — plain `bigint` (not the `= 0n` initializer
  // trick, which is only needed when the DB default must survive an
  // omitted-value insert). Matches CreditGrant.amountCredits.
  @Column({ name: 'overage_credits', type: 'bigint', transformer: bigintTransformer }) overageCredits!: bigint;
  @Column({ name: 'billing_mode', type: 'enum', enum: BillingModeENUM, enumName: 'billing_mode' }) billingMode!: BillingModeENUM;
  @Column({ name: 'status', type: 'enum', enum: CREDIT_OVERAGE_STATUSES, enumName: 'credit_overage_status', default: CreditOverageStatusENUM.PENDING })
  status!: CreditOverageStatus;
  @Column({ name: 'stripe_invoice_line_ref', type: 'varchar', length: 200, nullable: true }) stripeInvoiceLineRef!: string | null;
  /** The subscription whose next invoice takes the item. NULL without an item, and once a last invoice was made for what that one left. */
  @Column({ name: 'stripe_subscription_id', type: 'varchar', length: 200, nullable: true }) stripeSubscriptionId!: string | null;
  /** The close that produced this row. NULL on rows from before closes were recorded; those are never billed. */
  @Column({ name: 'close_id', type: 'uuid', nullable: true }) closeId!: string | null;
  /** Price per credit when the period closed (negotiated rate, else the peg). */
  @Column({ name: 'rate_micro_cents', type: 'bigint', nullable: true, transformer: bigintTransformer }) rateMicroCents!: bigint | null;
  /** First attempt to create the Stripe invoice item; set before the call so a lost answer is looked up, not repeated. */
  @Column({ name: 'stripe_attempted_at', type: 'timestamptz', nullable: true }) stripeAttemptedAt!: Date | null;
  @Column({ name: 'computed_at', type: 'timestamptz', default: () => 'now()' }) computedAt!: Date;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
}
