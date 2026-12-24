import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { BillingModeENUM } from '@redbricksoftware/token-svc-shared-dto/enums/billingMode.enum';
import { bigintTransformer } from '../../shared/bigint.transformer.js';

/**
 * What decided how much overage an org could run up, until `changedAt`. A close
 * bills what was allowed when the credits were spent, not what holds by the time
 * the period is closed. Rows are only added. Each records one of the two: the
 * subscription, or the billing terms.
 */
@Entity({ name: 'credit_limit_changes' })
@Index('credit_limit_change_org_idx', ['orgId', 'changedAt'])
export class CreditLimitChange {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'org_id', type: 'uuid' }) orgId!: string;
  @Column({ name: 'changed_at', type: 'timestamptz', default: () => 'clock_timestamp()' }) changedAt!: Date;
  /** Whether the subscription counted as paid until then; NULL when this row is about the terms. */
  @Column({ name: 'was_paid', type: 'boolean', nullable: true }) wasPaid!: boolean | null;
  /** The terms in force until then; mode NULL when this row is about the subscription. */
  @Column({ name: 'was_billing_mode', type: 'enum', enum: BillingModeENUM, enumName: 'billing_mode', nullable: true }) wasBillingMode!: BillingModeENUM | null;
  @Column({ name: 'was_overage_cap_credits', type: 'bigint', nullable: true, transformer: bigintTransformer }) wasOverageCapCredits!: bigint | null;
  @Column({ name: 'was_overage_rate_micro_cents', type: 'bigint', nullable: true, transformer: bigintTransformer }) wasOverageRateMicroCents!: bigint | null;
}
