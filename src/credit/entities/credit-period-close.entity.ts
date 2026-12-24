import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { bigintTransformer } from '../../shared/bigint.transformer.js';

/** One closed credit period of an org. Written once, after the period's last day, and never recomputed. */
@Entity({ name: 'credit_period_closes' })
@Index('credit_period_close_org_period_uq', ['orgId', 'periodKey'], { unique: true })
export class CreditPeriodClose {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'org_id', type: 'uuid' }) orgId!: string;
  @Column({ name: 'period_key', type: 'varchar', length: 32 }) periodKey!: string;
  /** Start of the range this close settled; later than the calendar period's start when the billing period changed inside it. */
  @Column({ name: 'period_start', type: 'timestamptz' }) periodStart!: Date;
  @Column({ name: 'period_end', type: 'timestamptz' }) periodEnd!: Date;
  @Column({ name: 'billing_mode', type: 'enum', enum: BillingModeENUM, enumName: 'billing_mode' }) billingMode!: BillingModeENUM;
  /** Plan allotment granted for this period. */
  @Column({ name: 'allotment_credits', type: 'bigint', default: 0, transformer: bigintTransformer }) allotmentCredits: bigint = 0n;
  @Column({ name: 'spent_micro', type: 'bigint', default: 0, transformer: bigintTransformer }) spentMicro: bigint = 0n;
  /** Spend no grant covered, in either billing mode. */
  @Column({ name: 'uncovered_credits', type: 'bigint', default: 0, transformer: bigintTransformer }) uncoveredCredits: bigint = 0n;
  /** The part of it that is billed; always 0 for a prepaid org. */
  @Column({ name: 'overage_credits', type: 'bigint', default: 0, transformer: bigintTransformer }) overageCredits: bigint = 0n;
  @Column({ name: 'rollover_credits', type: 'bigint', default: 0, transformer: bigintTransformer }) rolloverCredits: bigint = 0n;
  @Column({ name: 'closed_at', type: 'timestamptz', default: () => 'now()' }) closedAt!: Date;
}
